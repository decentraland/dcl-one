import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { pngBytes } from "#test/helpers/synthetic.js";
import { RenderError } from "../logic/captures.js";
import { contentHash } from "../logic/content-hash.js";
import { manifest } from "../manifest/index.js";
import type { CaptureRequest, RenderInput } from "../types.js";
import { createNativeRenderer, MAX_PICTURE_BYTES, probeRenderer } from "./native.js";

const SIZE = manifest.rendering.imageSizePx;
const [MALE, FEMALE] = manifest.rendering.bodyShapes;
const OPTIONS = { build: "test", realm: "https://node.example" };

// A stand-in for item_render --serve: the same stdin/stdout protocol, a PNG per picture, a log line that is not a result.
// The item's category picks a failure: "broken" (the item's fault), "flaky" (worth another run), "silent" (no answer),
// "crash" (the process exits), "link" (each picture a symlink), "huge" (each picture past the size cap),
// "swap" (the job folder a symlink to another folder).
const FAKE_RENDERER = `#!/usr/bin/env node
const { mkdirSync, writeFileSync, readFileSync, appendFileSync, symlinkSync } = require("node:fs");
const { join } = require("node:path");
const out = process.argv[process.argv.indexOf("--out") + 1];
const png = readFileSync(join(__dirname, "picture.png"));
writeFileSync(join(__dirname, "start-" + process.pid + ".json"), JSON.stringify({ argv: process.argv.slice(2), env: process.env }));
console.log("2026-12-10T00:00:00Z INFO engine started");
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf("\\n")) >= 0) {
    const job = JSON.parse(buffer.slice(0, newline));
    buffer = buffer.slice(newline + 1);
    appendFileSync(join(__dirname, "jobs.ndjson"), JSON.stringify({ pid: process.pid, ...job }) + "\\n");
    if (job.urn) {
      mkdirSync(join(out, job.id), { recursive: true });
      writeFileSync(join(out, job.id, "probe.png"), png);
      console.log(JSON.stringify({ id: job.id, ok: true, files: [{ path: join(out, job.id, "probe.png"), bodyShape: "male", yaw: 0, opaquePixels: 9 }], ms: 1, frames: 2 }));
      continue;
    }
    const data = job.entity.data ?? job.entity.emoteDataADR74;
    if (data.category === "silent") continue;
    if (data.category === "crash") process.exit(3);
    if (data.category === "broken" || data.category === "flaky") {
      console.log(JSON.stringify({ id: job.id, ok: false, error: data.category, retryable: data.category === "flaky", ms: 1, frames: 0 }));
      continue;
    }
    readFileSync(new URL(data.representations[0].contents[0].url));
    if (data.category === "swap") {
      mkdirSync(join(__dirname, "elsewhere-" + job.id), { recursive: true });
      symlinkSync(join(__dirname, "elsewhere-" + job.id), join(out, job.id));
    } else mkdirSync(join(out, job.id), { recursive: true });
    const files = [];
    for (const shape of job.bodyShapes) for (const time of job.times ?? [undefined]) for (const yaw of job.yaws) {
      const path = join(out, job.id, shape + "_" + (time ?? "x") + "_" + yaw + ".png");
      if (data.category === "link") symlinkSync(join(__dirname, "picture.png"), path);
      else if (data.category === "huge") writeFileSync(path, Buffer.alloc(${MAX_PICTURE_BYTES + 1}));
      else writeFileSync(path, png);
      files.push({ path, bodyShape: shape, yaw, ...(time === undefined ? {} : { time }), opaquePixels: 9 });
    }
    console.log(JSON.stringify({ id: job.id, ok: true, files, ms: 1, frames: 3 }));
  }
});
`;

const input: RenderInput = {
  files: new Map([["male.glb", new Uint8Array([1, 2, 3])], ["female.glb", new Uint8Array([4, 5, 6])]]),
  item: { category: "hat", representations: [{ bodyShapes: [MALE], mainFile: "male.glb", contents: ["male.glb"] }, { bodyShapes: [FEMALE], mainFile: "female.glb", contents: ["female.glb"] }] },
  itemType: "wearable",
  category: "hat"
};

const withCategory = (category: string): RenderInput => ({ ...input, item: { ...input.item, category }, category });

function request(rendererBuild: string, fields: Partial<CaptureRequest>): CaptureRequest {
  const bodyShape = fields.bodyShape ?? MALE;
  const id = `${bodyShape.split(":").pop()}-${fields.view}-${fields.azimuthDegrees}-${fields.pose ?? "rest"}`;
  return { id, key: id, inputDigest: "input", rendererBuild, recipeVersion: 1, bodyShape, mainFile: "male.glb", view: "avatar", azimuthDegrees: 0, size: SIZE, ...fields };
}

async function withFakeRenderer(run: (command: string, log: string, directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "native-renderer-"));
  const command = join(directory, "item_render");
  const log = join(directory, "jobs.ndjson");
  await writeFile(command, FAKE_RENDERER);
  await chmod(command, 0o755);
  await writeFile(join(directory, "picture.png"), pngBytes(SIZE, SIZE));
  try {
    await run(command, log, directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const jobsIn = async (log: string) => (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line));

describe("createNativeRenderer", () => {
  it("draws every requested view through one item_render job per body shape, view, pose and skin", async () => {
    await withFakeRenderer(async (command, log) => {
      const renderer = await createNativeRenderer({ command, ...OPTIONS, workDirectory: await mkdtemp(join(tmpdir(), "native-work-")), jobTimeoutMs: 90_000 });
      const requests = [
        ...[0, 90, 180].map((azimuthDegrees) => request(renderer.buildId, { view: "avatar", azimuthDegrees })),
        ...[0, 90].map((azimuthDegrees) => request(renderer.buildId, { bodyShape: FEMALE, view: "avatar", azimuthDegrees, pose: "dab", timeFraction: 0.5, skin: "00ff00" })),
        request(renderer.buildId, { view: "wearable", azimuthDegrees: 90 })
      ];
      const records = await renderer.capture(input, requests);
      await renderer.stop();
      assert.deepEqual(records.map((record) => record.request.id).sort(), requests.map((r) => r.id).sort());
      assert.ok(records.every((record) => record.width === SIZE && record.height === SIZE));
      const jobs = await jobsIn(log);
      assert.deepEqual(jobs.map((job) => [job.bodyShapes, job.view, job.pose, job.yaws, job.times, job.skin, job.size, job.deadlineMs]), [
        [["male"], "avatar", manifest.rendering.wearablePose, [0, 90, 180], [manifest.rendering.wearablePoseFraction], manifest.rendering.skin, SIZE, 90_000],
        [["female"], "avatar", "dab", [0, 90], [0.5], "00ff00", SIZE, 90_000],
        [["male"], "wearable", undefined, [90], undefined, manifest.rendering.skin, SIZE, 90_000]
      ]);
      assert.ok(jobs.every((job) => !("params" in job) && !("background" in job)));
      assert.ok(jobs.every((job) => new URL(job.entity.data.representations[0].contents[0].url).protocol === "file:"));
      assert.equal(fileURLToPath(jobs[0].entity.data.representations[0].contents[0].url).endsWith("male.glb"), true);
    });
  });

  it("draws an emote in the avatar view at its time fractions, with no pose", async () => {
    await withFakeRenderer(async (command, log) => {
      const renderer = await createNativeRenderer({ command, ...OPTIONS });
      const emote: RenderInput = { ...input, itemType: "emote", category: "dance", item: { ...input.item, category: "dance", loop: true } };
      await renderer.capture(emote, [0, 0.5, 1].map((timeFraction) => request(renderer.buildId, { view: "avatar", timeFraction, id: `t${timeFraction}`, key: `t${timeFraction}` })));
      await renderer.stop();
      const [job] = await jobsIn(log);
      assert.deepEqual([job.view, job.pose, job.times, job.entity.emoteDataADR74.loop], ["avatar", undefined, [0, 0.5, 1], true]);
    });
  });

  it("hands the renderer the item's whole data block, with what the normalized item owns put back", async () => {
    await withFakeRenderer(async (command, log) => {
      const renderer = await createNativeRenderer({ command, ...OPTIONS });
      const springBones = { version: 1, models: { anyhash: { hair: { stiffness: 1 } } } };
      const item = {
        ...input.item,
        category: "upper_body",
        hides: ["hands"],
        removesDefaultHiding: ["hands"],
        data: { category: "hat", hides: [], representations: "raw", removesDefaultHiding: "raw", outlineCompatible: false, useVertexColor: true, springBones, futureField: 7 }
      };
      await renderer.capture({ ...input, item, category: "upper_body" }, [request(renderer.buildId, { view: "avatar" })]);
      await renderer.stop();
      const [{ entity }] = await jobsIn(log);
      const { representations, ...rest } = entity.data;
      assert.deepEqual(rest, { category: "upper_body", hides: ["hands"], replaces: [], removesDefaultHiding: ["hands"], outlineCompatible: false, useVertexColor: true, springBones, futureField: 7 });
      assert.deepEqual(representations.map((rep: { mainFile: string }) => rep.mainFile), ["male.glb", "female.glb"]);
    });
  });

  it("names each wearable main file's published hash, else its CIDv1, and no other file's", async () => {
    await withFakeRenderer(async (command, log) => {
      const renderer = await createNativeRenderer({ command, ...OPTIONS });
      const files = new Map([...input.files, ["texture.png", pngBytes(2, 2)]]);
      const item = { ...input.item, representations: [
        { bodyShapes: [MALE], mainFile: "male.glb", contents: ["male.glb", "texture.png"] },
        { bodyShapes: [FEMALE], mainFile: "female.glb", contents: ["female.glb"] }
      ] };
      const content = [{ file: "male.glb", hash: "bafkreipublished" }, { file: "texture.png", hash: "bafkreitexture" }];
      await renderer.capture({ ...input, files, item, content }, [request(renderer.buildId, { view: "avatar" })]);
      await renderer.stop();
      const [{ entity }] = await jobsIn(log);
      const [male, female] = entity.data.representations;
      assert.deepEqual(male.contents.map(({ key, hash }: { key: string; hash?: string }) => [key, hash]), [["male.glb", "bafkreipublished"], ["texture.png", undefined]]);
      assert.equal(female.contents[0].hash, await contentHash(input.files.get("female.glb")!, 1));
    });
  });

  it("keeps an emote's own fields and its normalized loop, and names no hash", async () => {
    await withFakeRenderer(async (command, log) => {
      const renderer = await createNativeRenderer({ command, ...OPTIONS });
      const item = { ...input.item, category: "dance", loop: true, data: { loop: "raw", startAnimation: { loop: true }, outcomes: [] } };
      await renderer.capture({ ...input, itemType: "emote", category: "dance", item }, [request(renderer.buildId, { view: "avatar", timeFraction: 0 })]);
      await renderer.stop();
      const [{ entity }] = await jobsIn(log);
      const { representations, ...rest } = entity.emoteDataADR74;
      assert.deepEqual(rest, { category: "dance", loop: true, startAnimation: { loop: true }, outcomes: [] });
      assert.ok(representations.every((rep: { contents: { hash?: string }[] }) => rep.contents.every((content) => content.hash === undefined)));
    });
  });

  it("starts item_render with the realm and an environment that holds none of the host's secrets", async () => {
    await withFakeRenderer(async (command, _log, directory) => {
      process.env.WEARABLE_VALIDATOR_CALLBACK_SECRET = "fake-secret";
      try {
        const renderer = await createNativeRenderer({ command, ...OPTIONS });
        await renderer.capture(input, [request(renderer.buildId, { view: "avatar" })]);
        await renderer.stop();
      } finally {
        delete process.env.WEARABLE_VALIDATOR_CALLBACK_SECRET;
      }
      const { readdir } = await import("node:fs/promises");
      const [start] = (await readdir(directory)).filter((name) => name.startsWith("start-"));
      const { argv, env } = JSON.parse(await readFile(join(directory, start), "utf8"));
      assert.deepEqual([argv[0], argv[3], argv[4]], ["--serve", "--realm", OPTIONS.realm]);
      assert.equal(env.DCL_PEER_BASE, OPTIONS.realm);
      assert.equal(env.WEARABLE_VALIDATOR_CALLBACK_SECRET, undefined);
      assert.ok(env.HOME && env.DCL_PROFILE_DIR, "a home of its own");
    });
  });

  it("replaces the renderer process after its share of jobs", async () => {
    await withFakeRenderer(async (command, log) => {
      const renderer = await createNativeRenderer({ command, ...OPTIONS, jobsPerProcess: 2 });
      const requests = [MALE, FEMALE].flatMap((bodyShape) => (["avatar", "wearable"] as const).map((view) => request(renderer.buildId, { bodyShape, view })));
      await renderer.capture(input, requests);
      await renderer.stop();
      const pids = (await jobsIn(log)).map((job) => job.pid);
      assert.equal(pids.length, 4);
      assert.deepEqual([pids[0] === pids[1], pids[1] === pids[2], pids[2] === pids[3]], [true, false, true]);
    });
  });

  it("says whether another run may draw an item the renderer refused", async () => {
    await withFakeRenderer(async (command) => {
      const renderer = await createNativeRenderer({ command, ...OPTIONS });
      for (const [category, retryable] of [["broken", false], ["flaky", true]] as const) {
        const error = await renderer.capture(withCategory(category), [request(renderer.buildId, { view: "avatar" })]).then(() => undefined, (e: unknown) => e);
        assert.ok(error instanceof RenderError, category);
        assert.equal(error.retryable, retryable, category);
      }
      await renderer.stop();
    });
  });

  it("reads a picture only from a regular file in its job folder, no larger than any picture", async () => {
    await withFakeRenderer(async (command, _log, directory) => {
      const renderer = await createNativeRenderer({ command, ...OPTIONS });
      const [record] = await renderer.capture(input, [request(renderer.buildId, { view: "avatar" })]);
      assert.deepEqual(record.bytes, new Uint8Array(await readFile(join(directory, "picture.png"))));
      for (const [category, refusal] of [["link", /is a link/], ["huge", /larger than/], ["swap", /behind a link/]] as const) {
        await assert.rejects(renderer.capture(withCategory(category), [request(renderer.buildId, { view: "avatar" })]), refusal, category);
      }
      await renderer.stop();
    });
  });

  it("kills a renderer that stops answering and starts another for the next item", async () => {
    await withFakeRenderer(async (command, log) => {
      const renderer = await createNativeRenderer({ command, ...OPTIONS, jobTimeoutMs: 200 });
      const error = await renderer.capture(withCategory("silent"), [request(renderer.buildId, { view: "avatar" })]).then(() => undefined, (e: unknown) => e);
      assert.ok(error instanceof RenderError && error.retryable, "a timeout may pass on another run");
      await renderer.capture(input, [request(renderer.buildId, { view: "avatar" })]);
      await renderer.stop();
      const [silent, drawn] = (await jobsIn(log)).map((job) => job.pid);
      assert.notEqual(silent, drawn);
    });
  });

  it("signals no process group once the renderer has exited, since its id may be another process's", async () => {
    await withFakeRenderer(async (command) => {
      const renderer = await createNativeRenderer({ command, ...OPTIONS });
      const kill = process.kill;
      const groups: number[] = [];
      process.kill = ((pid: number, signal?: string | number) => {
        if (pid < 0) groups.push(pid);
        return kill.call(process, pid, signal);
      }) as typeof process.kill;
      try {
        await assert.rejects(renderer.capture(withCategory("crash"), [request(renderer.buildId, { view: "avatar" })]), /exited/);
        await renderer.stop();
      } finally {
        process.kill = kill;
      }
      assert.deepEqual(groups, []);
    });
  });

  it("never hands the renderer a model that points at a file outside the item", async () => {
    const outside = ["http://169.254.170.2/v2/credentials", "file:///etc/passwd", "/etc/passwd", "//host/x.png", "../../x.png", "textures/%2e%2e/%2e%2e/x.png", "C:/x.png", "..\\x.png", "%252e%252e/%252e%252e/%252e%252e/etc/passwd", ".%252e/.%252e/etc/passwd", "%252e%252e%252f%252e%252e%252fetc/passwd", "..%255c..%255cetc", "x.bin?/../../etc/passwd", "file%253A///etc/passwd"];
    for (const uri of outside) {
      await withFakeRenderer(async (command, log) => {
        const renderer = await createNativeRenderer({ command, ...OPTIONS });
        const glb = glbNaming(uri);
        const item: RenderInput = { ...input, files: new Map([["male.glb", glb], ["female.glb", glb]]) };
        await assert.rejects(renderer.capture(item, [request(renderer.buildId, { view: "avatar" })]), /outside the item/, uri);
        await renderer.stop();
        await assert.rejects(readFile(log), `the renderer never saw a job for ${uri}`);
      });
    }
  });

  it("draws a model that names a file next to it in the item, as smart wearables do", async () => {
    for (const uri of ["Bubble.png", "textures/Bubble%20Y.png", "./Bubble.png", "textures/../Bubble.png"]) {
      await withFakeRenderer(async (command, log) => {
        const renderer = await createNativeRenderer({ command, ...OPTIONS });
        const glb = glbNaming(uri);
        const item: RenderInput = { ...input, files: new Map([["male.glb", glb], ["female.glb", glb]]) };
        await renderer.capture(item, [request(renderer.buildId, { view: "avatar" })]);
        await renderer.stop();
        assert.ok((await readFile(log, "utf8")).length > 0, `the renderer got the job for ${uri}`);
      });
    }
  });

  it("checks a .gltf's URIs like a GLB's, whatever the file is named, and draws one with everything embedded", async () => {
    const gltf = (uri: string) => new TextEncoder().encode(JSON.stringify({ asset: { version: "2.0" }, buffers: [{ byteLength: 4, uri }] }));
    const gltfInput = (bytes: Uint8Array): RenderInput => ({
      ...input,
      item: { ...input.item, representations: [{ bodyShapes: [MALE], mainFile: "male.gltf", contents: ["male.gltf"] }, { bodyShapes: [FEMALE], mainFile: "female.glb", contents: ["female.glb"] }] },
      files: new Map([["male.gltf", bytes], ["female.glb", bytes]])
    });
    for (const uri of ["http://169.254.170.2/v2/credentials", "../../x.bin", "%252e%252e/%252e%252e/etc/passwd"]) {
      await withFakeRenderer(async (command, log) => {
        const renderer = await createNativeRenderer({ command, ...OPTIONS });
        await assert.rejects(renderer.capture(gltfInput(gltf(uri)), [request(renderer.buildId, { view: "avatar" })]), /outside the item/, uri);
        await renderer.stop();
        await assert.rejects(readFile(log), `the renderer never saw a job for ${uri}`);
      });
    }
    await withFakeRenderer(async (command, log) => {
      const renderer = await createNativeRenderer({ command, ...OPTIONS });
      await renderer.capture(gltfInput(gltf("data:application/octet-stream;base64,AAAAAA==")), [request(renderer.buildId, { view: "avatar" })]);
      await renderer.stop();
      assert.ok((await readFile(log, "utf8")).length > 0, "the renderer got the embedded .gltf");
    });
  });

  it("writes only the files the representations draw, and never outside the item's folder", async () => {
    await withFakeRenderer(async (command) => {
      const work = await mkdtemp(join(tmpdir(), "native-work-"));
      const renderer = await createNativeRenderer({ command, ...OPTIONS, workDirectory: work });
      const escaping: RenderInput = {
        ...input,
        files: new Map([...input.files, ["../../escape.sh", new Uint8Array([1])]]),
        item: { ...input.item, representations: [{ bodyShapes: [MALE], mainFile: "male.glb", contents: ["male.glb", "../../escape.sh"] }] }
      };
      await assert.rejects(renderer.capture(escaping, [request(renderer.buildId, { view: "avatar" })]), /not a file inside the item/);
      const undeclared: RenderInput = { ...input, files: new Map([...input.files, ["../../stray.sh", new Uint8Array([1])]]) };
      await renderer.capture(undeclared, [request(renderer.buildId, { view: "avatar" })]);
      await renderer.stop();
      // the item folder is <work>/items/<run>/item, so two levels up is <work>/items
      await assert.rejects(readFile(join(work, "items", "escape.sh")));
      await assert.rejects(readFile(join(work, "items", "stray.sh")));
    });
  });

  it("refuses requests planned for another renderer build", async () => {
    await withFakeRenderer(async (command) => {
      const renderer = await createNativeRenderer({ command, ...OPTIONS });
      await assert.rejects(renderer.capture(input, [request("other-build", { view: "avatar" })]), /different renderer build/);
    });
  });

  it("identifies the renderer build, so another build's pictures are not reused", async () => {
    const one = await createNativeRenderer({ command: "item_render", ...OPTIONS });
    const other = await createNativeRenderer({ command: "item_render", ...OPTIONS, build: "other" });
    assert.notEqual(one.buildId, other.buildId);
  });

  it("says when the renderer cannot start", async () => {
    const renderer = await createNativeRenderer({ command: "/nonexistent/item_render", ...OPTIONS });
    await assert.rejects(renderer.capture(input, [request(renderer.buildId, { view: "avatar" })]), /could not start|exited/);
  });
});

describe("probeRenderer", () => {
  it("draws a published item by its urn", async () => {
    await withFakeRenderer(async (command, log) => {
      const probe = await probeRenderer({ command, realm: OPTIONS.realm });
      assert.equal(probe.ok, true, probe.error);
      const [job] = await jobsIn(log);
      assert.match(job.urn, /^urn:decentraland:off-chain:base-avatars:/);
    });
  });

  it("answers why a renderer that cannot start is unusable", async () => {
    const probe = await probeRenderer({ command: "/nonexistent/item_render", realm: OPTIONS.realm, timeoutMs: 1000 });
    assert.equal(probe.ok, false);
    assert.match(probe.error ?? "", /could not start|exited/);
  });
});

// a GLB with a JSON chunk only, whose one buffer is named by uri
function glbNaming(uri: string): Uint8Array {
  const json = new TextEncoder().encode(JSON.stringify({ asset: { version: "2.0" }, buffers: [{ byteLength: 4, uri }] }));
  const glb = new Uint8Array(20 + Math.ceil(json.length / 4) * 4).fill(32);
  const view = new DataView(glb.buffer);
  for (const [offset, value] of [[0, 0x46546c67], [4, 2], [8, glb.length], [12, glb.length - 20], [16, 0x4e4f534a]]) view.setUint32(offset, value, true);
  glb.set(json, 20);
  return glb;
}
