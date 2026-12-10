import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const SCRIPTS = path.dirname(fileURLToPath(import.meta.url));
const HELPER = pathToFileURL(path.join(SCRIPTS, "run-as-command.mts")).href;

let root = "";

function node(args: string[], cwd = root): { status: number | null; stdout: string; stderr: string } {
  const { status, stdout, stderr } = spawnSync(process.execPath, args, { encoding: "utf8", cwd });
  return { status, stdout, stderr };
}

beforeAll(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "sites-command-"));
  fs.mkdirSync(path.join(root, "real"));
  fs.writeFileSync(
    path.join(root, "real", "script.mts"),
    `import { runAsCommand } from ${JSON.stringify(HELPER)};\nconsole.log(runAsCommand(import.meta.url) ? "command" : "imported");\n`,
  );
  fs.writeFileSync(path.join(root, "real", "importer.mts"), `import "./script.mts";\n`);
  fs.symlinkSync(path.join(root, "real"), path.join(root, "linked-dir"));
  fs.symlinkSync(path.join(root, "real", "script.mts"), path.join(root, "linked-file.mts"));
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("runAsCommand", () => {
  it("is true for the file the command names, by any path that reaches it", () => {
    const command = { status: 0, stdout: "command\n", stderr: "" };
    expect(node([path.join(root, "real", "script.mts")])).toEqual(command);
    expect(node([path.join("real", "script.mts")])).toEqual(command);
    expect(node([path.join(root, "linked-dir", "script.mts")])).toEqual(command);
    expect(node([path.join(root, "linked-file.mts")])).toEqual(command);
  });

  it("is false for a module that another one imports", () => {
    const imported = { status: 0, stdout: "imported\n", stderr: "" };
    expect(node([path.join(root, "real", "importer.mts")])).toEqual(imported);
    expect(node([path.join(root, "linked-dir", "importer.mts")])).toEqual(imported);
    // The first argument after the code is `process.argv[1]` here, and names no file.
    const script = pathToFileURL(path.join(root, "real", "script.mts")).href;
    expect(node(["--input-type=module", "-e", `await import(${JSON.stringify(script)})`, "no-such-file"])).toEqual(imported);
  });

  it("is the one place of Sites that reads the path the command names", () => {
    const readers: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(file);
        else if (/\.m?ts$/.test(entry.name) && !/\.test\.m?ts$/.test(entry.name) && /process\.argv\[1\]|import\.meta\.main/.test(fs.readFileSync(file, "utf8"))) {
          readers.push(path.relative(SCRIPTS, file));
        }
      }
    };
    walk(SCRIPTS);
    expect(readers).toEqual(["run-as-command.mts"]);
  });
});

describe("scene-world as a command", () => {
  it("runs when the command names it through a symbolic link", () => {
    const link = path.join(root, "scene-world.mts");
    fs.symlinkSync(path.join(SCRIPTS, "drive", "scene-world.mts"), link);
    // No scene is named: the command has run when it says so.
    expect(node([link])).toEqual({ status: 2, stdout: "", stderr: "scene-world: --scene must name a folder with a scene.json\n" });
  });
});
