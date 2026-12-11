import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  catalogKeys,
  harvest,
  layoutOf,
  loadProgram,
  readApp,
  withCompiler,
  withSortedUnions,
  type CheckedSources,
  type Layout,
} from "./telemetry-catalog.mts";

const SCRIPTS = path.dirname(fileURLToPath(import.meta.url));
const SITES = path.resolve(SCRIPTS, "..");

/** A small app with the layout of Sites: the track functions, a catalog, and one file that calls them. */
const APP: Record<string, string> = {
  "tsconfig.json": JSON.stringify({
    compilerOptions: { strict: true, noEmit: true, target: "es2022", module: "esnext", moduleResolution: "bundler", types: [] },
    include: ["src"],
  }),
  "src/core/lib/telemetry/track.ts": [
    "export type TrackContext = { sid: string };",
    "export function track(name: string, props: Record<string, unknown>, ctx: TrackContext): void {}",
    "export function page(name: string, props: Record<string, unknown>, ctx: TrackContext): void {}",
    "",
  ].join("\n"),
  "src/core/lib/telemetry/events.ts": "export type AppEvents = { opened: { count: number }; closed: Record<string, never> };\n",
  "src/page.ts": [
    `import { page, track, type TrackContext } from "./core/lib/telemetry/track";`,
    "",
    "declare const ctx: TrackContext;",
    `declare const kind: "b" | "a";`,
    `declare const pair: ["z" | "y", number];`,
    `declare const tags: ("n" | "m" | null)[];`,
    `declare const table: Record<"k2" | "k1", { state: "on" | "off" }>;`,
    "declare const names: (string | null)[];",
    "",
    `track("opened", { kind, pair, tags, table, names, count: 1 }, ctx);`,
    `track("closed", {}, ctx);`,
    `page("home", {}, ctx);`,
    "",
  ].join("\n"),
};

/** A file that sends an event the catalog of the small app does not list. */
const UNLISTED = [
  `import { track, type TrackContext } from "./core/lib/telemetry/track";`,
  "declare const ctx: TrackContext;",
  `track("unlisted", {}, ctx);`,
  "",
].join("\n");

/** For a test that starts commands and searches the process table: both take seconds on a loaded machine. */
const SLOW = { timeout: 60_000 };

let tmp = "";
let at: Layout;

/** Writes the small app, with `files` over its own, in a new directory, and returns the directory. */
function writeApp(name: string, files: Record<string, string> = {}): string {
  const root = path.join(tmp, name);
  for (const [file, text] of Object.entries({ ...APP, ...files })) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  return root;
}

/**
 * The small app with a copy of the scripts and the packages of Sites beside it, as the script finds the app it
 * reads: the directory above its own.
 */
function writeAppWithScripts(name: string, files: Record<string, string> = {}): string {
  const root = writeApp(name, files);
  fs.mkdirSync(path.join(root, "scripts"));
  for (const entry of fs.readdirSync(SCRIPTS)) {
    if (entry.endsWith(".mts") && !entry.endsWith(".test.mts")) fs.copyFileSync(path.join(SCRIPTS, entry), path.join(root, "scripts", entry));
  }
  fs.symlinkSync(path.join(SITES, "node_modules"), path.join(root, "node_modules"));
  return root;
}

/** Runs the script of the app in `dir` as a command, the way `pnpm` runs `telemetry:check`. */
function run(dir: string, ...args: string[]): { status: number | null; stdout: string; stderr: string } {
  const { status, stdout, stderr } = spawnSync(process.execPath, [path.join(dir, "scripts", "telemetry-catalog.mts"), ...args], {
    encoding: "utf8",
  });
  return { status, stdout, stderr };
}

/** The compiler processes that run for the app in `root`, from the process table: each is started with `--cwd <root>`. */
function compilersOf(root: string): number[] {
  const started = `--cwd ${root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}( |$)`;
  // pgrep prints the matching process ids and ends with 1 when there is none.
  const { status, stdout } = spawnSync("pgrep", ["-f", "--", started], { encoding: "utf8" });
  if (status !== 0 && status !== 1) throw new Error(`pgrep did not search the processes (status ${status})`);
  return stdout.split("\n").filter(Boolean).map(Number);
}

/** Waits until no compiler process runs for the app in `root`: a stopped one leaves the process table a moment later. */
function noCompilerOf(root: string): Promise<void> {
  return vi.waitFor(() => expect(compilersOf(root)).toEqual([]), { timeout: 20_000, interval: 100 });
}

beforeAll(() => {
  // The real path: the compiler is given it, and a link to an app is made beside the app.
  tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "sites-telemetry-"));
  at = layoutOf(writeApp("app"));
});

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("withSortedUnions", () => {
  it("sorts the members of a union wherever the type holds one", () => {
    expect(withSortedUnions(`("b" | "a")[]`)).toBe(`("a" | "b")[]`);
    expect(withSortedUnions(`readonly ("b" | 2 | "a" | 1)[]`)).toBe(`readonly ("a" | "b" | 1 | 2)[]`);
    expect(withSortedUnions(`("b" | null)[]`)).toBe(`("b" | null)[]`);
    expect(withSortedUnions(`(string | null)[]`)).toBe(`(null | string)[]`);
    expect(withSortedUnions(`["z" | "y", number, ...("d" | "c")[]]`)).toBe(`["y" | "z", number, ...("c" | "d")[]]`);
    expect(withSortedUnions(`Record<"k2" | "k1", { state: "on" | "off"; }>`)).toBe(`Record<"k1" | "k2", { state: "off" | "on"; }>`);
    expect(withSortedUnions(`{ a: "y" | "x"; b?: ("q" | "p")[] | undefined; }`)).toBe(`{ a: "x" | "y"; b?: ("p" | "q")[] | undefined; }`);
    expect(withSortedUnions("Map<string, Set<2 | 1>> & { tag: `${\"b\" | \"a\"}-id`; }")).toBe(
      "Map<string, Set<1 | 2>> & { tag: `${\"a\" | \"b\"}-id`; }",
    );
  });

  it("keeps a member's parentheses, sorts inside it, and writes a repeated member once", () => {
    expect(withSortedUnions(`((value: "b" | "a") => void) | "z" | (() => void)`)).toBe(`"z" | (() => void) | ((value: "a" | "b") => void)`);
    expect(withSortedUnions(`("b" | "a")[] | ("a" | "b")[]`)).toBe(`("a" | "b")[]`);
  });

  it("sorts the unions of a function type whose parameter is destructured with shorthand names", () => {
    expect(withSortedUnions(`(this: Window, { a, b }: { a: "y" | "x"; b: number; }) => asserts a is "x"`)).toBe(
      `(this: Window, { a, b }: { a: "x" | "y"; b: number; }) => asserts a is "x"`,
    );
    expect(withSortedUnions(`({ a, b: [c, d], ...rest }: { a: 2 | 1; b: ["q" | "p", number]; e: string; }) => void`)).toBe(
      `({ a, b: [c, d], ...rest }: { a: 1 | 2; b: ["p" | "q", number]; e: string; }) => void`,
    );
  });

  it("returns a type with no union as the compiler printed it, a bar inside a string included", () => {
    expect(withSortedUnions("{ a: string;   b: number; }")).toBe("{ a: string;   b: number; }");
    expect(withSortedUnions(`"b | a"`)).toBe(`"b | a"`);
    expect(withSortedUnions(`["b | a", 'd|c']`)).toBe(`["b | a", 'd|c']`);
  });

  it("stops on text that is not a type", () => {
    expect(() => withSortedUnions(`"b" | ... 3 more ... | "a"`)).toThrow(/^printed-type\.ts:1: \S/);
    expect(() => withSortedUnions(`"b" | "a"; type Other = 1`)).toThrow("not one type");
  });
});

describe("the catalog of a small app", () => {
  it("reads the track calls with their sites, the catalog, and the unions sorted at every depth", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { data, cataloged } = readApp(at);
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();

    expect([...cataloged].sort()).toEqual(["closed", "opened"]);
    expect(data.dynamic).toEqual([]);
    expect([...data.events].map(([name, entry]) => [name, entry.sites])).toEqual([
      ["opened", ["src/page.ts:10"]],
      ["closed", ["src/page.ts:11"]],
    ]);
    expect(Object.fromEntries([...data.events.get("opened")!.props].map(([name, prop]) => [name, [...prop.types]]))).toEqual({
      kind: [`"a" | "b"`],
      pair: [`["y" | "z", number]`],
      tags: [`("m" | "n" | null)[]`],
      table: [`Record<"k1" | "k2", { state: "off" | "on"; }>`],
      // The compiler prints this one as `(string | null)[]`.
      names: ["(null | string)[]"],
      count: ["number"],
    });
  });

  it("stops with the call when the type checker gives no answer about it", () => {
    withCompiler(at.root, (api, padded) => {
      const program = loadProgram(api, padded, at);
      const without = (override: Partial<Record<keyof CheckedSources["checker"], unknown>>): CheckedSources => ({
        ...program,
        checker: Object.assign(Object.create(program.checker) as CheckedSources["checker"], override),
      });
      /** A checker with no type for the nodes with this text, and the real answer for every other node. */
      const noTypeAt = (text: string) =>
        without({
          getTypeAtLocation: (node: { getText(): string }) =>
            node.getText() === text ? undefined : program.checker.getTypeAtLocation(node as never),
        });

      expect(harvest(program, at).events.size).toBe(2);
      expect(() => harvest(noTypeAt("track"), at)).toThrow("src/page.ts:10: the type checker gave no type for the callee");
      expect(() => harvest(noTypeAt(`"opened"`), at)).toThrow("src/page.ts:10: the type checker gave no type for the event name");
      expect(() => harvest(noTypeAt("{}"), at)).toThrow("src/page.ts:11: the type checker gave no type for the event properties");
      expect(() => harvest(without({ getTypeOfSymbol: () => undefined }), at)).toThrow(
        "src/page.ts:10: the type checker gave no type for parameter 3 of the callee",
      );
      expect(() => harvest(without({ getWidenedType: () => undefined }), at)).toThrow(
        "src/page.ts:10: the type checker gave no widened type for the event properties",
      );
      expect(catalogKeys(program, at).size).toBe(2);
    });
  });
});

describe("withCompiler", () => {
  it("returns what the read returns and leaves no compiler process", SLOW, async () => {
    const own = layoutOf(writeApp("returns"));
    expect(
      withCompiler(own.root, (api, padded) => {
        const { sources } = loadProgram(api, padded, own);
        expect(compilersOf(own.root)).toHaveLength(1);
        return sources.length;
      }),
    ).toBe(3);
    await noCompilerOf(own.root);
  });

  it("throws the error of the read, the one the compiler process died with included", SLOW, () => {
    const failure = new Error("the read failed");
    expect(() =>
      withCompiler(at.root, () => {
        throw failure;
      }),
    ).toThrow(failure);

    const own = layoutOf(writeApp("died"));
    let first: unknown;
    let thrown: unknown;
    try {
      withCompiler(own.root, (api, padded) => {
        const program = loadProgram(api, padded, own);
        const [pid, ...others] = compilersOf(own.root);
        expect(others).toEqual([]);
        process.kill(pid!, "SIGKILL");
        try {
          return harvest(program, own);
        } catch (died) {
          first = died;
          throw died;
        }
      });
    } catch (died) {
      thrown = died;
    }
    expect(first).toBeInstanceOf(Error);
    expect(thrown).toBe(first);
  });
});

describe("the script as a command", () => {
  it("passes an app whose catalog lists its events, and leaves no compiler process", SLOW, async () => {
    const dir = writeAppWithScripts("in-sync");
    expect(run(dir, "--contract")).toMatchObject({ status: 0, stderr: "" });
    expect(run(dir, "--check")).toMatchObject({
      status: 0,
      stdout: "telemetry catalog in sync: 2 events\ntelemetry contract in sync: 2 events\n",
      stderr: "",
    });
    await noCompilerOf(dir);
  });

  it("refuses an event the catalog does not list with status 1 and the call, also through a symbolic link", SLOW, async () => {
    const dir = writeAppWithScripts("unlisted", { "src/extra.ts": UNLISTED });
    const link = path.join(tmp, "link");
    fs.symlinkSync(dir, link);
    for (const named of [dir, link]) {
      const result = run(named, "--check");
      expect(result.stderr, named).toContain("uncataloged event: unlisted (src/extra.ts:3)");
      expect(result.status, named).toBe(1);
    }
    await noCompilerOf(dir);
  });

  it("ends with status 1 and the error when the read fails, and leaves no compiler process", SLOW, async () => {
    const dir = writeAppWithScripts("failing");
    const { trackFile } = layoutOf(dir);
    fs.rmSync(trackFile);
    const result = run(dir, "--check");
    expect(result.stderr).toContain(`${trackFile} is not in the program`);
    expect(result.status).toBe(1);
    await noCompilerOf(dir);
  });
});

describe("the compiler's script API", () => {
  it("is imported by one file of the app", () => {
    const importers: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (!["node_modules", "build", "dist", "content"].includes(entry.name) && !entry.name.startsWith(".")) walk(file);
        } else if (/\.[cm]?[jt]sx?$/.test(entry.name) && /from\s+["']typescript\/unstable|\(\s*["']typescript\/unstable/.test(fs.readFileSync(file, "utf8"))) {
          importers.push(path.relative(SITES, file));
        }
      }
    };
    walk(SITES);
    expect(importers).toEqual([path.join("scripts", "telemetry-catalog.mts")]);
  });
});
