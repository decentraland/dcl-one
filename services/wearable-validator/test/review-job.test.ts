import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createConfigComponent } from "@well-known-components/env-config-provider";
import { manifest } from "@dcl-regenesislabs/wearable-validator";
import { createBuilderComponent, SIGNATURE_HEADER, signature, TIMESTAMP_HEADER } from "../src/adapters/builder.js";
import { noModelReviewer } from "../src/adapters/reviewer.js";
import { collectionResult, createReviewJob, mergeVisual, picturesOf, PICTURES_PER_ITEM, STOPPED_BEFORE_ITEM, STOPPED_IN_ITEM, visualRetryDelays, type CollectionResultBody, type ItemResult, type ReviewJobComponents } from "../src/logic/review-job.js";
import { InvalidReviewRequest, parseReviewRequest, type ValidationRequest } from "../src/logic/review-request.js";
import { fakeRenderer, fakeReviewer, flakyReviewer, silentLogs, type RenderCalls } from "./fakes.js";
import type { CaptureRecord, CaptureRequest, Finding, Result, Reviewer } from "@dcl-regenesislabs/wearable-validator";
import { syntheticEntity, type SyntheticEntity } from "@dcl-regenesislabs/wearable-validator/test/entity";
import { pngBytes, syntheticGlb, syntheticZip } from "@dcl-regenesislabs/wearable-validator/test/synthetic";

// one pixel over the facial texture limit: stays an error if the limit moves
const FACIAL_TOO_BIG = manifest.textures.facialMaxSize + 1;

const API = "https://builder.example";
const SECRET = "example-validator-secret";
const VALIDATION = "44444444-5555-4666-8777-888888888888";
const CLAIM = "77777777-6666-4555-8444-333333333333";
const COLLECTION = "99999999-8888-4777-8666-555555555555";
const ITEMS = ["11111111-2222-4333-8444-555555555555", "22222222-3333-4444-8555-666666666666"];

const item = (entity: SyntheticEntity, itemId: string, overrides: Record<string, unknown> = {}) => ({
  itemId,
  contentHash: `bafkrei${itemId.slice(0, 8)}`,
  metadata: entity.metadata,
  contents: Object.fromEntries(entity.content.map(({ file, hash }) => [file, hash])),
  ...overrides
});
const request = (items: unknown[], overrides: Record<string, unknown> = {}) => ({ validationId: VALIDATION, claimId: CLAIM, collectionId: COLLECTION, leaseUntil: "2026-01-01T00:30:00.000Z", items, ...overrides });

interface Call {
  url: string;
  headers: Record<string, string>;
  body: string;
}

/**
 * The Builder: storage by hash; the claims route answering each claim with the next of `claims` (a status, or a claimed
 * request as data), then 204; the lease route with the next of `leases` (then 200); the picture route with the next of
 * `pictureStatuses` (then 200 and a hash of its own); and the verdict route answering each post with the next of
 * `statuses` (then 204). `posts` holds the verdicts, `pictures` the pictures taken, `signed` every signed call.
 */
function fakeBuilder(entities: SyntheticEntity[], statuses: number[] = [], claims: unknown[] = [], leases: number[] = [], pictureStatuses: number[] = []) {
  const byHash = new Map(entities.flatMap((entity) => entity.content.map(({ file, hash }) => [hash, entity.files.get(file)!] as const)));
  const posts: Call[] = [];
  const signed: Call[] = [];
  const downloads: string[] = [];
  const pictures: { url: string; body: { claimId: string; itemId: string; picture: string }; hash: string }[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = String(input);
    const stored = /^https:\/\/builder\.example\/v1\/storage\/contents\/([^/]+)$/.exec(url);
    if (stored) {
      downloads.push(stored[1]);
      const bytes = byHash.get(stored[1]);
      return bytes ? new Response(bytes.slice().buffer as ArrayBuffer) : new Response("missing", { status: 404 });
    }
    const call = { url, headers: (init?.headers ?? {}) as Record<string, string>, body: String(init?.body) };
    signed.push(call);
    if (url === `${API}/v1/validator/claims`) {
      const next = claims.shift();
      if (next === undefined) return new Response(null, { status: 204 });
      return typeof next === "number" ? new Response("refused", { status: next }) : Response.json({ ok: true, data: next });
    }
    if (url.endsWith("/pictures")) {
      const status = pictureStatuses.shift() ?? 200;
      if (status !== 200) return new Response("refused", { status });
      const hash = `bafkreipicture${pictures.length}`;
      pictures.push({ url, body: JSON.parse(call.body), hash });
      return Response.json({ ok: true, data: { hash } });
    }
    if (url.endsWith("/lease")) {
      const status = leases.shift() ?? 200;
      return status === 200 ? Response.json({ ok: true, data: { leaseUntil: "2026-01-01T01:00:00.000Z" } }) : new Response("refused", { status });
    }
    posts.push(call);
    return new Response(null, { status: statuses.shift() ?? 204 });
  };
  return { fetch, posts, signed, downloads, pictures, body: (n = 0) => JSON.parse(posts[n].body) as CollectionResultBody };
}

/** The job wired to fakes. Waits before a retry return at once, recorded in `sleeps`, after `onSleep`. */
async function job(builder: ReturnType<typeof fakeBuilder>, secret = SECRET, reviewer: Reviewer = fakeReviewer(), onSleep?: (ms: number, signal: AbortSignal) => void, extra: Partial<ReviewJobComponents> = {}) {
  const logs = silentLogs();
  const calls: RenderCalls = { started: 0 };
  const sleeps: number[] = [];
  const config = createConfigComponent({ BUILDER_API_URL: `${API}/`, WEARABLE_VALIDATOR_CALLBACK_SECRET: secret });
  const sleep = async (ms: number, signal: AbortSignal) => void (sleeps.push(ms), onSleep?.(ms, signal));
  const reviewJob = createReviewJob({ logs, builder: await createBuilderComponent({ config, logs, fetch: builder.fetch, sleep: async () => {} }), renderer: fakeRenderer(calls), reviewer, sleep, ...extra });
  return { reviewJob, calls, sleeps };
}

/** A smart wearable: a scene and the bundle it runs. */
async function smartWearable(): Promise<SyntheticEntity> {
  const scene = new TextEncoder().encode(JSON.stringify({ main: "bin/game.js", requiredPermissions: [] }));
  const zip = await syntheticZip({ extraFiles: { "scene.json": scene, "bin/game.js": new TextEncoder().encode("playSound('beat.mp3')") } });
  return syntheticEntity(zip, `urn:decentraland:amoy:collections-v2:0x${"cd".repeat(20)}:0`);
}

const inconclusive = (request: { images: { id: string }[] }) => ({ verdict: "inconclusive", summary: "The item is too small to judge.", reviewedCaptureIds: request.images.map((image) => image.id), findings: [] });

let clean: SyntheticEntity;
let heavy: SyntheticEntity;
let eyebrows: SyntheticEntity;
before(async () => {
  // a facial feature is PNGs, not a model: its representation's main file is the texture
  const representation = { bodyShapes: ["urn:decentraland:off-chain:base-avatars:BaseMale"], mainFile: "eyebrows.png", contents: ["eyebrows.png", "eyebrows_mask.png"] };
  const manifest = { name: "Brows", description: "synthetic", rarity: "common", data: { category: "eyebrows", tags: [], hides: [], replaces: [], representations: [representation] } };
  eyebrows = await syntheticEntity(await syntheticZip({ manifest, extraFiles: { "eyebrows.png": pngBytes(256, 256), "eyebrows_mask.png": pngBytes(256, 256) } }), `urn:decentraland:amoy:collections-v2:0x${"ab".repeat(20)}:2`);
  eyebrows.files.delete("model.glb");
  eyebrows.content = eyebrows.content.filter(({ file }) => file !== "model.glb");
  clean = await syntheticEntity(await syntheticZip(), `urn:decentraland:amoy:collections-v2:0x${"ab".repeat(20)}:0`);
  heavy = await syntheticEntity(await syntheticZip({ glb: await syntheticGlb({ triangles: 5000 }) }), `urn:decentraland:amoy:collections-v2:0x${"ab".repeat(20)}:1`);
});

describe("parseReviewRequest", () => {
  it("reads the Builder's request", () => {
    const parsed = parseReviewRequest(request([item(clean, ITEMS[0])]));
    assert.deepEqual([parsed.validationId, parsed.collectionId, parsed.items.length, parsed.items[0].itemType], [VALIDATION, COLLECTION, 1, "wearable"]);
    const emote = parseReviewRequest(request([item(clean, ITEMS[0], { metadata: { ...clean.metadata, emoteDataADR74: {} } })]));
    assert.equal(emote.items[0].itemType, "emote", "an emote is told by its emoteDataADR74");
  });

  it("takes a smart wearable's many files, up to the rule book's entry cap", () => {
    const files = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, n) => [`male/images/key-${n}.png`, `bafkrei${n}`]));
    // DJ Cat, a published smart wearable, ships 137 files
    assert.equal(Object.keys(parseReviewRequest(request([item(clean, ITEMS[0], { contents: files(137) })])).items[0].contents).length, 137);
    assert.throws(() => parseReviewRequest(request([item(clean, ITEMS[0], { contents: files(manifest.fileSize.maxEntries + 1) })])), InvalidReviewRequest);
  });

  it("refuses anything it could not act on safely", () => {
    const refused = (value: unknown) => assert.throws(() => parseReviewRequest(value), InvalidReviewRequest);
    refused("not an object");
    refused(request([item(clean, ITEMS[0])], { validationId: "1" }));
    refused(request([]));
    refused(request(Array.from({ length: 51 }, () => item(clean, ITEMS[0]))));
    refused(request([item(clean, "not-a-uuid")]));
    refused(request([item(clean, ITEMS[0], { contents: { "../../etc/passwd": "bafkreiabc" } })]));
    refused(request([item(clean, ITEMS[0], { contents: { "male\\..\\x.glb": "bafkreiabc" } })]));
    refused(request([item(clean, ITEMS[0], { contents: { "model.glb": "../storage" } })]));
  });
});

describe("collectionResult", () => {
  const req = { validationId: VALIDATION, claimId: CLAIM, collectionId: COLLECTION, items: [] } as ValidationRequest;
  const result = (passed: boolean | null, unsupported = false) => ({ passed, ...(unsupported ? { unsupported } : {}) }) as ItemResult;

  it("passes when every item passed, rejects when every item is decided and one failed", () => {
    assert.equal(collectionResult(req, [result(true), result(true)]).verdict, "passed");
    assert.equal(collectionResult(req, [result(true), result(false)]).verdict, "rejected");
  });

  it("answers error while an item is undecided: unsupported goes to a person, anything else is worth sending again", () => {
    assert.deepEqual(pick(collectionResult(req, [result(true), result(null, true)])), { verdict: "error", reason: "unsupported", retryable: false });
    assert.deepEqual(pick(collectionResult(req, [result(false), result(null)])), { verdict: "error", reason: undefined, retryable: true });
  });

  const pick = ({ verdict, reason, retryable }: CollectionResultBody) => ({ verdict, reason, retryable });
});

describe("mergeVisual", () => {
  const capture = (key: string, sha256: string): CaptureRecord => ({ request: { id: key, key } as CaptureRequest, bytes: new Uint8Array(), sha256, width: 1, height: 1 });
  const warning = (check: string): Finding => ({ check, group: "rendering", severity: "warning", message: `${check} warns.`, rule: "V-02", docs: "https://docs.example" });
  const summary = { errors: 0, warnings: 0, checked: 0, skipped: 0 };

  it("replaces the rows and findings of the checks asked again, adds only the views never drawn, and gives no verdict", () => {
    const first: Result = {
      passed: null,
      checks: [
        { check: "render-valid", group: "rendering", status: "passed", coverage: "complete" },
        { check: "thumbnail-honesty", group: "rendering", status: "warning", coverage: "complete" },
        { check: "visual-quality", group: "rendering", status: "errored", coverage: "missing", retryable: true }
      ],
      findings: [warning("thumbnail-honesty")],
      captures: [capture("front", "a"), capture("side", "b")],
      summary
    };
    const again: Result = {
      passed: null,
      checks: [{ check: "visual-quality", group: "rendering", status: "warning", coverage: "complete" }],
      findings: [warning("visual-quality")],
      // the retry hands back the views it was given, one with other bytes, and one it had to draw
      captures: [capture("front", "a"), capture("side", "b2"), capture("motion", "c")],
      summary
    };
    const merged = mergeVisual(first, again);
    assert.deepEqual(merged.checks.map((row) => `${row.check}:${row.status}`), ["render-valid:passed", "thumbnail-honesty:warning", "visual-quality:warning"]);
    assert.deepEqual(merged.findings.map((finding) => finding.check), ["thumbnail-honesty", "visual-quality"]);
    assert.deepEqual(merged.captures.map((entry) => `${entry.request.key}:${entry.sha256}`), ["front:a", "side:b", "motion:c"], "a view is the capture it was requested as: listed once, as first drawn");
    assert.equal(merged.passed, null, "a subset of the checks is never a verdict");
    assert.deepEqual(merged.summary, { errors: 0, warnings: 2, checked: 3, skipped: 0 });
  });

  it("drops the findings of a check asked again before adding its new ones", () => {
    const row = { check: "smart-wearable-code", group: "code" as const, coverage: "complete" as const };
    const stale = { ...warning("smart-wearable-code"), group: "code" as const, message: "stale" };
    const fresh = { ...stale, severity: "error" as const, message: "fresh" };
    const merged = mergeVisual({ passed: null, checks: [{ ...row, status: "warning" }], findings: [stale], captures: [], summary }, { passed: null, checks: [{ ...row, status: "failed" }], findings: [fresh], captures: [], summary });
    assert.deepEqual([merged.checks[0].status, merged.findings.map((finding) => finding.message), merged.summary.errors], ["failed", ["fresh"], 1]);
  });
});

describe("visualRetryDelays", () => {
  it("reads VISUAL_RETRY_DELAYS_MS: unset is 10 s then 30 s, empty turns retries off, anything else must be whole milliseconds", () => {
    assert.deepEqual(visualRetryDelays(undefined), [10_000, 30_000]);
    assert.deepEqual(visualRetryDelays("5000, 20000,60000"), [5_000, 20_000, 60_000]);
    assert.deepEqual(visualRetryDelays(""), []);
    for (const bad of ["10s", "-1", "1.5", "10000,,30000"]) assert.throws(() => visualRetryDelays(bad), /VISUAL_RETRY_DELAYS_MS/);
  });
});

describe("the review job", () => {
  it("validates every item and posts one signed result in the Builder's shape", async () => {
    const builder = fakeBuilder([clean, heavy]);
    const { reviewJob, calls } = await job(builder);
    await reviewJob.process(request([item(clean, ITEMS[0]), item(heavy, ITEMS[1])]));
    assert.equal(calls.started, 2, "one render per item, the item with code errors included");
    const [post] = builder.posts;
    assert.equal(post.url, `${API}/v1/collections/${COLLECTION}/validation-result`);
    assert.equal(post.headers[SIGNATURE_HEADER], signature(SECRET, post.headers[TIMESTAMP_HEADER], "POST", `/v1/collections/${COLLECTION}/validation-result`, post.body), "the Builder can check it came from us");
    const body = builder.body();
    assert.deepEqual([body.validationId, body.claimId, body.verdict, body.rulesVersion], [VALIDATION, CLAIM, "rejected", manifest.version]);
    assert.deepEqual(body.items.map(({ itemId, contentHash, passed }) => [itemId, contentHash, passed]), [[ITEMS[0], "bafkrei11111111", true], [ITEMS[1], "bafkrei22222222", false]]);
    const triangles = body.items[1].findings.find((finding) => finding.check === "triangle-count")!;
    assert.deepEqual([triangles.rule, triangles.severity, typeof triangles.measured, typeof triangles.limit, typeof triangles.fix], ["M-01", "error", "number", "number", "string"]);
  });

  it("passes a hat up to 10% over its triangle budget, with the overage as a warning the Builder can show", async () => {
    const nearLimit = await syntheticEntity(await syntheticZip({ glb: await syntheticGlb({ triangles: 1600 }) }), `urn:decentraland:amoy:collections-v2:0x${"ab".repeat(20)}:3`);
    const builder = fakeBuilder([nearLimit]);
    const { reviewJob } = await job(builder);
    await reviewJob.process(request([item(nearLimit, ITEMS[0])]));
    const body = builder.body();
    assert.deepEqual([body.verdict, body.items[0].passed], ["passed", true], "the curators' margin: a warning, not a rejection");
    const triangles = body.items[0].findings.find((finding) => finding.check === "triangle-count")!;
    assert.deepEqual([triangles.severity, triangles.measured, triangles.limit], ["warning", 1600, 1500]);
  });

  it("asks an unanswered model check again on the views it already drew, so the item still gets its verdict", async () => {
    const builder = fakeBuilder([clean]);
    const reviewer = flakyReviewer({ "visual-quality": 1 });
    const { reviewJob, calls, sleeps } = await job(builder, SECRET, reviewer);
    await reviewJob.process(request([item(clean, ITEMS[0])]));
    const once = await job(fakeBuilder([clean]));
    await once.reviewJob.process(request([item(clean, ITEMS[0])]));
    assert.equal(reviewer.calls["visual-quality"], 2, "asked once more");
    assert.equal(reviewer.calls["thumbnail-honesty"], 1, "an answered check is not asked again");
    assert.deepEqual(sleeps, [10_000]);
    assert.equal(calls.started, 1, "one render for the item");
    assert.equal(calls.frames, once.calls.frames, "no view drawn twice");
    // every drawing has bytes of its own: the same digests are the same views, not new ones
    assert.deepEqual(reviewer.seen["visual-quality"][1], reviewer.seen["visual-quality"][0], "asked about the views drawn the first time");
    const body = builder.body();
    assert.deepEqual([body.items[0].passed, body.verdict], [true, "passed"]);
  });

  it("stops after two more tries, 10 s and 30 s apart, and leaves the item without a verdict, worth sending again", async () => {
    const builder = fakeBuilder([clean]);
    const reviewer = flakyReviewer({ "visual-quality": 99 });
    const { reviewJob, sleeps } = await job(builder, SECRET, reviewer);
    await reviewJob.process(request([item(clean, ITEMS[0])]));
    assert.equal(reviewer.calls["visual-quality"], 3, "the first call and two retries");
    assert.deepEqual(sleeps, [10_000, 30_000]);
    const body = builder.body();
    assert.equal(body.items[0].passed, null);
    assert.deepEqual([body.verdict, body.retryable], ["error", true]);
  });

  it("fails the item when the check asked again answers that it fails", async () => {
    const smart = await smartWearable();
    const builder = fakeBuilder([smart]);
    const malicious = (req: { texts?: { id: string }[] }) => ({
      verdict: "malicious",
      summary: "Sends the wearer's address to an outside server.",
      findings: [{ kind: "malicious", message: "It posts the player's address to evil.example.", fileId: req.texts!.find((text) => text.id.endsWith("game.js"))!.id, excerpt: "fetch(\"https://evil.example\")" }]
    });
    const reviewer = flakyReviewer({ "smart-wearable-code": 1 }, { "smart-wearable-code": malicious });
    const { reviewJob, sleeps } = await job(builder, SECRET, reviewer);
    await reviewJob.process(request([item(smart, ITEMS[0])]));
    assert.deepEqual([reviewer.calls["smart-wearable-code"], sleeps], [2, [10_000]]);
    const body = builder.body();
    assert.deepEqual([body.items[0].passed, body.verdict], [false, "rejected"]);
    const code = body.items[0].findings.filter((finding) => finding.check === "smart-wearable-code");
    assert.deepEqual(code.map((finding) => finding.severity), ["error"], "the retried row's finding, once");
    assert.match(code[0].message, /^Malicious code: It posts the player's address/);
  });

  it("never asks again for an inconclusive answer: the model declined to judge, and a person decides", async () => {
    const builder = fakeBuilder([clean]);
    const reviewer = flakyReviewer({}, { "visual-quality": inconclusive });
    const { reviewJob, sleeps } = await job(builder, SECRET, reviewer);
    await reviewJob.process(request([item(clean, ITEMS[0])]));
    assert.deepEqual([reviewer.calls["visual-quality"], sleeps], [1, []]);
    assert.equal(builder.body().items[0].passed, null);
  });

  it("never asks again without a model: the same question would get the same answer", async () => {
    const builder = fakeBuilder([clean]);
    const noModel = noModelReviewer();
    const asked: Record<string, number> = {};
    const reviewer: Reviewer = { review: async (req, signal) => ((asked[req.check] = (asked[req.check] ?? 0) + 1), noModel.review(req, signal)) };
    const { reviewJob, sleeps } = await job(builder, SECRET, reviewer);
    await reviewJob.process(request([item(clean, ITEMS[0])]));
    assert.deepEqual([asked, sleeps], [{ "thumbnail-honesty": 1, "visual-quality": 1 }, []]);
    assert.equal(builder.body().items[0].passed, null);
  });

  it("neither waits nor asks again once the job is stopping, and a stop during a wait ends it", async () => {
    const stoppedFirst = flakyReviewer({ "visual-quality": 1 });
    const before = await job(fakeBuilder([clean]), SECRET, stoppedFirst);
    before.reviewJob.stop();
    await before.reviewJob.process(request([item(clean, ITEMS[0])]));
    assert.deepEqual([stoppedFirst.calls["visual-quality"], before.sleeps], [undefined, []], "no item is started once the job is stopping");

    const stoppedWaiting = flakyReviewer({ "visual-quality": 1 });
    let aborted: boolean | undefined;
    const during: Awaited<ReturnType<typeof job>> = await job(fakeBuilder([clean]), SECRET, stoppedWaiting, (_ms, signal) => {
      during.reviewJob.stop();
      aborted = signal.aborted;
    });
    await during.reviewJob.process(request([item(clean, ITEMS[0])]));
    assert.equal(aborted, true, "stop() ends the wait at once");
    assert.deepEqual([stoppedWaiting.calls["visual-quality"], during.sleeps], [1, [10_000]], "and nothing is asked after it");
  });

  it("does not ask again when the wait and one model timeout per check would outlast the claim's time", async () => {
    const builder = fakeBuilder([clean]);
    const reviewer = flakyReviewer({ "visual-quality": 1 });
    // a minute left: less than 10 s plus the adapter's 300 s timeout
    const { reviewJob, sleeps } = await job(builder, SECRET, reviewer, undefined, { claimTimeMs: 60_000 });
    await reviewJob.process(request([item(clean, ITEMS[0])]));
    assert.deepEqual([reviewer.calls["visual-quality"], sleeps], [1, []]);
    assert.equal(builder.body().items[0].passed, null);
  });

  it("downloads a file both body shapes share once", async () => {
    const builder = fakeBuilder([clean]);
    const { reviewJob } = await job(builder);
    const [model] = clean.content;
    await reviewJob.process(request([item(clean, ITEMS[0], { contents: { ...item(clean, ITEMS[0]).contents, [`female/${model.file}`]: model.hash } })]));
    assert.equal(builder.downloads.filter((hash) => hash === model.hash).length, 1);
  });

  it("refuses a file whose declared length is over the item's cap without reading its body", async () => {
    let read = false;
    const fetch: typeof globalThis.fetch = async () => {
      const body = new ReadableStream<Uint8Array>(
        {
          pull: (controller) => {
            read = true;
            controller.enqueue(new Uint8Array(2 * 1024 * 1024));
            controller.close();
          }
        },
        { highWaterMark: 0 }
      );
      return new Response(body, { headers: { "content-length": String(2 * 1024 * 1024) } });
    };
    const config = createConfigComponent({ BUILDER_API_URL: API, WEARABLE_VALIDATOR_CALLBACK_SECRET: SECRET, MAX_UPLOAD_BYTES: String(1024 * 1024) });
    const client = await createBuilderComponent({ config, logs: silentLogs(), fetch });
    await assert.rejects(client.fetchFiles(parseReviewRequest(request([item(clean, ITEMS[0])])).items[0]), /exceed 1 MB/);
    assert.equal(read, false);
  });

  it("stops reading a body with no declared length once it passes the item's cap", async () => {
    let pulls = 0;
    let cancelled = false;
    const fetch: typeof globalThis.fetch = async () =>
      new Response(
        new ReadableStream<Uint8Array>(
          {
            pull: (controller) => {
              pulls++;
              controller.enqueue(new Uint8Array(256 * 1024));
            },
            cancel: () => {
              cancelled = true;
            }
          },
          { highWaterMark: 0 }
        )
      );
    const config = createConfigComponent({ BUILDER_API_URL: API, WEARABLE_VALIDATOR_CALLBACK_SECRET: SECRET, MAX_UPLOAD_BYTES: String(1024 * 1024) });
    const client = await createBuilderComponent({ config, logs: silentLogs(), fetch });
    await assert.rejects(client.fetchFiles(parseReviewRequest(request([item(clean, ITEMS[0])])).items[0]), /exceed 1 MB/);
    // the fifth chunk passes 1 MB; the response may ask one chunk ahead
    assert.ok(pulls <= 6 && cancelled, `${pulls} chunks read, cancelled: ${cancelled}`);
  });

  it("counts the files downloaded at once together against the item's cap", async () => {
    const chunk = 64 * 1024;
    const declared = 8 * chunk;
    let started = 0;
    let pulled = 0;
    let release = () => {};
    const allStarted = new Promise<void>((resolve) => (release = resolve));
    const fetch: typeof globalThis.fetch = async () => {
      // every download passes its declared-length check before any body is read
      if (++started === 6) release();
      await allStarted;
      let sent = 0;
      const body = new ReadableStream<Uint8Array>(
        {
          pull: (controller) => {
            pulled += chunk;
            controller.enqueue(new Uint8Array(chunk));
            if ((sent += chunk) === declared) controller.close();
          }
        },
        { highWaterMark: 0 }
      );
      return new Response(body, { headers: { "content-length": String(declared) } });
    };
    const contents = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`file${i}.glb`, `bafkreifile${i}`]));
    const config = createConfigComponent({ BUILDER_API_URL: API, WEARABLE_VALIDATOR_CALLBACK_SECRET: SECRET, MAX_UPLOAD_BYTES: String(1024 * 1024) });
    const client = await createBuilderComponent({ config, logs: silentLogs(), fetch });
    await assert.rejects(client.fetchFiles(parseReviewRequest(request([item(clean, ITEMS[0], { contents })])).items[0]), /exceed 1 MB/);
    // the six bodies hold 3 MB; reading stops one chunk per download past the cap
    assert.ok(started === 6 && pulled <= 1024 * 1024 + 6 * chunk, `${pulled} bytes read`);
  });

  it("reports an item it cannot fetch as undecided and still validates the others", async () => {
    const builder = fakeBuilder([clean]);
    const { reviewJob } = await job(builder);
    await reviewJob.process(request([item(clean, ITEMS[0], { contents: { "model.glb": "bafkreinothere" } }), item(clean, ITEMS[1])]));
    const body = builder.body();
    assert.deepEqual(body.items.map((entry) => entry.passed), [null, true]);
    assert.match(body.items[0].error!, /Builder storage answered 404/);
    assert.deepEqual([body.verdict, body.retryable], ["error", true]);
  });

  it("gives a facial feature no verdict and calls it unsupported, so the collection goes to a person and is not retried", async () => {
    const builder = fakeBuilder([clean, eyebrows]);
    const { reviewJob } = await job(builder);
    await reviewJob.process(request([item(clean, ITEMS[0]), item(eyebrows, ITEMS[1])]));
    const body = builder.body();
    assert.deepEqual(body.items.map(({ passed, unsupported }) => [passed, unsupported]), [[true, undefined], [null, true]]);
    assert.deepEqual([body.verdict, body.reason, body.retryable], ["error", "unsupported", false]);
  });

  it("rejects a facial feature with errors instead of calling it undecided, so the Builder doesn't retry it", async () => {
    const representation = { bodyShapes: ["urn:decentraland:off-chain:base-avatars:BaseMale"], mainFile: "eyebrows.png", contents: ["eyebrows.png", "eyebrows_mask.png"] };
    const manifest = { name: "Big Brows", description: "synthetic", rarity: "common", data: { category: "eyebrows", tags: [], hides: [], replaces: [], representations: [representation] } };
    const big = await syntheticEntity(await syntheticZip({ manifest, extraFiles: { "eyebrows.png": pngBytes(FACIAL_TOO_BIG, FACIAL_TOO_BIG), "eyebrows_mask.png": pngBytes(FACIAL_TOO_BIG, FACIAL_TOO_BIG) } }), `urn:decentraland:amoy:collections-v2:0x${"ab".repeat(20)}:4`);
    big.files.delete("model.glb");
    big.content = big.content.filter(({ file }) => file !== "model.glb");
    const builder = fakeBuilder([clean, big]);
    const { reviewJob } = await job(builder);
    await reviewJob.process(request([item(clean, ITEMS[0]), item(big, ITEMS[1])]));
    const body = builder.body();
    assert.deepEqual(body.items.map(({ passed, unsupported }) => [passed, unsupported]), [[true, undefined], [false, undefined]]);
    assert.deepEqual([body.verdict, body.retryable], ["rejected", undefined], "a decided rejection, not an error to send again");
  });

  it("retries the callback on 5xx, 408 and 429, stops at a 4xx it meant, and reports the result untaken after the last try", async () => {
    const flaky = fakeBuilder([clean], [503, 429, 408]);
    await (await job(flaky)).reviewJob.process(request([item(clean, ITEMS[0])]));
    assert.equal(flaky.posts.length, 4);
    const refused = fakeBuilder([clean], [400]);
    await (await job(refused)).reviewJob.process(request([item(clean, ITEMS[0])]));
    assert.equal(refused.posts.length, 1, "a 400 is not retried");
    const down = fakeBuilder([clean], [500, 500, 500, 500, 500]);
    await (await job(down)).reviewJob.process(request([item(clean, ITEMS[0])]));
    assert.equal(down.posts.length, 5);
  });

  it("stops the work and posts nothing once the Builder says the claim is no longer current", async () => {
    const builder = fakeBuilder([clean], [], [], [409]);
    const { reviewJob, calls } = await job(builder, SECRET, fakeReviewer(), undefined, { leaseEveryMs: 1 });
    await reviewJob.process(request([item(clean, ITEMS[0]), item(clean, ITEMS[1])]));
    const leases = builder.signed.filter((call) => call.url.endsWith("/lease"));
    assert.equal(leases[0].url, `${API}/v1/validator/claims/${VALIDATION}/lease`);
    assert.deepEqual(JSON.parse(leases[0].body), { claimId: CLAIM });
    assert.ok(calls.started < 2, "the second item is not reviewed");
    assert.equal(builder.posts.length, 0);
  });

  it("keeps the claim through a failed extension", async () => {
    const builder = fakeBuilder([clean], [], [], [503]);
    const { reviewJob } = await job(builder, SECRET, fakeReviewer(), undefined, { leaseEveryMs: 1 });
    await reviewJob.process(request([item(clean, ITEMS[0]), item(clean, ITEMS[1])]));
    assert.deepEqual(builder.body().items.map((entry) => entry.passed), [true, true]);
  });

  it("on a stop during a wait keeps the item's answers and posts the rest undecided, so the Builder hands the request out again", async () => {
    const builder = fakeBuilder([clean]);
    const during: Awaited<ReturnType<typeof job>> = await job(builder, SECRET, flakyReviewer({ "visual-quality": 1 }), () => during.reviewJob.stop());
    await during.reviewJob.process(request([item(clean, ITEMS[0]), item(clean, ITEMS[1])]));
    const body = builder.body();
    assert.deepEqual(body.items.map((entry) => entry.error ?? null), [null, STOPPED_BEFORE_ITEM]);
    assert.deepEqual([body.verdict, body.retryable], ["error", true]);
  });

  /** A renderer that draws every item but `hung` at once, and never finishes drawing `hung` until its signal aborts. */
  function hangingRenderer(calls: RenderCalls, hung: string, onHang: () => void = () => {}): ReturnType<typeof fakeRenderer> {
    const drawing = fakeRenderer(calls);
    return {
      ...drawing,
      forItem: async (itemId) => {
        const drawer = await drawing.forItem(itemId);
        if (itemId !== hung) return drawer;
        return {
          ...drawer,
          capture: (_input, _requests, signal) =>
            new Promise((_resolve, reject) => {
              signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
              onHang();
            })
        };
      }
    };
  }

  it("cuts an item that runs past the claim's time and posts the items already finished", async () => {
    const builder = fakeBuilder([clean]);
    const calls: RenderCalls = { started: 0 };
    const lines: string[] = [];
    const record = (message: string) => void lines.push(message);
    const logs = { getLogger: () => ({ log: record, debug: record, info: record, warn: record, error: record }) };
    // time enough for the first item on a slow runner; the second never finishes
    const { reviewJob } = await job(builder, SECRET, fakeReviewer(), undefined, { logs, renderer: hangingRenderer(calls, ITEMS[1]), claimTimeMs: 4_000 });
    const third = "33333333-4444-4555-8666-777777777777";
    await reviewJob.process(request([item(clean, ITEMS[0]), item(clean, ITEMS[1]), item(clean, third)]));
    const body = builder.body();
    assert.deepEqual(body.items.map((entry) => [entry.passed, entry.error ?? null]), [[true, null], [null, STOPPED_IN_ITEM], [null, STOPPED_BEFORE_ITEM]]);
    assert.deepEqual([body.verdict, body.retryable], ["error", true], "worth sending again");
    assert.ok(!lines.includes("collection validated") && lines.some((line) => line.startsWith("collection not finished")));
  });

  it("cuts the item in hand on a stop instead of waiting for it", async () => {
    const builder = fakeBuilder([clean]);
    const calls: RenderCalls = { started: 0 };
    const running: Awaited<ReturnType<typeof job>> = await job(builder, SECRET, fakeReviewer(), undefined, { renderer: hangingRenderer(calls, ITEMS[0], () => running.reviewJob.stop()) });
    await running.reviewJob.process(request([item(clean, ITEMS[0]), item(clean, ITEMS[1])]));
    assert.equal(calls.started, 1);
    const body = builder.body();
    assert.deepEqual(body.items.map((entry) => entry.error ?? null), [STOPPED_IN_ITEM, STOPPED_BEFORE_ITEM]);
    assert.deepEqual([body.verdict, body.retryable], ["error", true]);
  });

  it("settles a claimed request it cannot act on as an error a curator takes", async () => {
    const builder = fakeBuilder([clean]);
    const { reviewJob, calls } = await job(builder);
    await reviewJob.process(request([item(clean, "not-a-uuid")]));
    assert.equal(calls.started, 0);
    const body = builder.body();
    assert.deepEqual([body.validationId, body.claimId, body.verdict, body.retryable, body.items], [VALIDATION, CLAIM, "error", false, []]);
    const nameless = fakeBuilder([clean]);
    await (await job(nameless)).reviewJob.process({ items: [] });
    assert.equal(nameless.posts.length, 0, "without its ids there is nothing to settle");
  });

  it("claims, waits a poll interval on 204, backs off on errors, and stops when asked", async () => {
    const claimed = request([item(clean, ITEMS[0])]);
    const builder = fakeBuilder([clean], [], [503, 401, claimed]);
    let polls = 0;
    const running: Awaited<ReturnType<typeof job>> = await job(builder, SECRET, fakeReviewer(), () => {
      if (++polls === 4) running.reviewJob.stop();
    });
    await running.reviewJob.run({ pollIntervalMs: 60_000 });
    assert.deepEqual(running.sleeps, [60_000, 120_000, 60_000, 60_000], "two failures back off, then a 204 after the claim waits one interval");
    assert.deepEqual(builder.posts.map((post) => JSON.parse(post.body).validationId), [VALIDATION]);
    const claims = builder.signed.filter((call) => call.url === `${API}/v1/validator/claims`);
    assert.equal(claims.length, 5);
    assert.ok(claims.every((call) => call.body === "{}" && call.headers[SIGNATURE_HEADER] === signature(SECRET, call.headers[TIMESTAMP_HEADER], "POST", "/v1/validator/claims", "{}")));
  });

  it("signs as the node verifies, by the vectors its own tests check", () => {
    const fixture = JSON.parse(readFileSync(new URL("../../catalyst/tests/fixtures/validator-signature/vectors.json", import.meta.url), "utf8")) as { secret: string; vectors: { timestamp: string; method: string; path: string; body: string; signature: string }[] };
    assert.ok(fixture.vectors.length > 0);
    for (const vector of fixture.vectors) assert.equal(signature(fixture.secret, vector.timestamp, vector.method, vector.path, vector.body), vector.signature);
  });

  it("signs the path as requested, below the node's prefix", async () => {
    const builder = fakeBuilder([clean]);
    const fetch: typeof globalThis.fetch = (input, init) => builder.fetch(String(input).replace("/builder-api", ""), init);
    const config = createConfigComponent({ BUILDER_API_URL: `${API}/builder-api`, WEARABLE_VALIDATOR_CALLBACK_SECRET: SECRET });
    const client = await createBuilderComponent({ config, logs: silentLogs(), fetch });
    assert.equal(await client.extend(VALIDATION, CLAIM), "extended");
    const [call] = builder.signed;
    assert.equal(call.headers[SIGNATURE_HEADER], signature(SECRET, call.headers[TIMESTAMP_HEADER], "POST", `/builder-api/v1/validator/claims/${VALIDATION}/lease`, call.body));
  });

  it("stores each item's front views under the claim and names them in the verdict", async () => {
    const builder = fakeBuilder([clean, heavy]);
    const { reviewJob } = await job(builder);
    await reviewJob.process(request([item(clean, ITEMS[0]), item(heavy, ITEMS[1])]));
    assert.ok(builder.pictures.length > 0, "the views are stored");
    for (const picture of builder.pictures) {
      assert.equal(picture.url, `${API}/v1/validator/claims/${VALIDATION}/pictures`);
      assert.equal(picture.body.claimId, CLAIM);
      assert.ok(Buffer.from(picture.body.picture, "base64").subarray(1, 4).toString() === "PNG", "a PNG");
    }
    const call = builder.signed.find((entry) => entry.url.endsWith("/pictures"))!;
    assert.equal(call.headers[SIGNATURE_HEADER], signature(SECRET, call.headers[TIMESTAMP_HEADER], "POST", `/v1/validator/claims/${VALIDATION}/pictures`, call.body));
    const body = builder.body();
    for (const [n, result] of body.items.entries()) {
      const stored = builder.pictures.filter((picture) => picture.body.itemId === ITEMS[n]).map((picture) => picture.hash);
      assert.ok(stored.length > 0 && stored.length <= PICTURES_PER_ITEM);
      assert.deepEqual(result.pictures?.map((picture) => picture.hash), stored, "the verdict names what the Builder took, item by item");
      for (const picture of result.pictures ?? []) assert.match(picture.view, /^(worn|alone)-[A-Za-z0-9.:_+-]{1,58}$/);
    }
    assert.equal(builder.posts.length, 1, "pictures are not verdicts");
  });

  it("leaves a picture the Builder refused out of the verdict, and stops on a claim it no longer holds", async () => {
    const refused = fakeBuilder([clean], [], [], [], [400]);
    await (await job(refused)).reviewJob.process(request([item(clean, ITEMS[0])]));
    const named = refused.body().items[0].pictures ?? [];
    assert.deepEqual(named.map((picture) => picture.hash), refused.pictures.map((picture) => picture.hash), "the refused one is not named");
    assert.equal(refused.body().items[0].passed, true, "a refused picture does not fail the item");
    const lost = fakeBuilder([clean], [], [], [], [409]);
    const { calls, reviewJob } = await job(lost);
    await reviewJob.process(request([item(clean, ITEMS[0]), item(clean, ITEMS[1])]));
    assert.deepEqual([lost.pictures.length, lost.posts.length, calls.started], [0, 0, 1], "nothing more is stored, reviewed or posted");
  });
  it("asks again for a picture the Builder did not take for a passing reason, as for a verdict", async () => {
    const builder = fakeBuilder([clean], [], [], [], [503, 429]);
    const timedOut = { done: false };
    const fetch: typeof globalThis.fetch = async (input, init) => {
      if (String(input).endsWith("/pictures") && !timedOut.done) {
        timedOut.done = true;
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      }
      return builder.fetch(input, init);
    };
    const { reviewJob } = await job({ ...builder, fetch });
    await reviewJob.process(request([item(clean, ITEMS[0])]));
    const tries = builder.signed.filter((call) => call.url.endsWith("/pictures"));
    const named = builder.body().items[0].pictures ?? [];
    assert.ok(named.length > 0 && named.length === builder.pictures.length, "every view is stored once the Builder takes it");
    assert.ok(timedOut.done);
    assert.equal(tries.length, builder.pictures.length + 2, "the 503 and the 429 are asked again");
  });

  it("stops asking again for a picture once the job is stopping, and still posts the verdict", async () => {
    const builder = fakeBuilder([clean], [], [], [], [503]);
    const logs = silentLogs();
    const config = createConfigComponent({ BUILDER_API_URL: API, WEARABLE_VALIDATOR_CALLBACK_SECRET: SECRET });
    let aborted: boolean | undefined;
    const client = await createBuilderComponent({
      config,
      logs,
      fetch: builder.fetch,
      sleep: async (_ms, signal) => {
        running.reviewJob.stop();
        aborted = signal?.aborted;
      }
    });
    const running: Awaited<ReturnType<typeof job>> = await job(builder, SECRET, undefined, undefined, { builder: client });
    await running.reviewJob.process(request([item(clean, ITEMS[0])]));
    assert.equal(aborted, true, "stop() ends the wait before the retry");
    assert.equal(builder.signed.filter((call) => call.url.endsWith("/pictures")).length, 1, "no picture is tried again or started after it");
    assert.deepEqual([builder.posts.length, builder.body().items[0].pictures, builder.body().items[0].passed], [1, undefined, true]);
  });

  it("stops asking again for a picture once the claim is lost", async () => {
    const leases: number[] = [];
    const builder = fakeBuilder([clean], [], [], leases, [503]);
    const fetch: typeof globalThis.fetch = async (input, init) => {
      if (String(input).endsWith("/pictures")) leases.push(409);
      return builder.fetch(input, init);
    };
    const config = createConfigComponent({ BUILDER_API_URL: API, WEARABLE_VALIDATOR_CALLBACK_SECRET: SECRET });
    let aborted: boolean | undefined;
    const sleep = (_ms: number, signal?: AbortSignal) =>
      new Promise<void>((resolve) => {
        const done = () => ((aborted = signal?.aborted), resolve());
        const timer = setTimeout(done, 1_000);
        signal?.addEventListener("abort", () => (clearTimeout(timer), done()), { once: true });
      });
    const client = await createBuilderComponent({ config, logs: silentLogs(), fetch, sleep });
    const { reviewJob } = await job({ ...builder, fetch }, SECRET, undefined, undefined, { builder: client, leaseEveryMs: 5 });
    await reviewJob.process(request([item(clean, ITEMS[0])]));
    assert.equal(aborted, true, "the lost claim ends the wait");
    assert.deepEqual([builder.signed.filter((call) => call.url.endsWith("/pictures")).length, builder.pictures.length, builder.posts.length], [1, 0, 0]);
  });

  it("skips the pictures left once the item's time for pictures is spent, and names fewer", async () => {
    const builder = fakeBuilder([clean]);
    let tries = 0;
    // the first picture is taken; the Builder never answers the next one
    const fetch: typeof globalThis.fetch = async (input, init) => {
      if (String(input).endsWith("/pictures") && tries++ > 0) {
        return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true }));
      }
      return builder.fetch(input, init);
    };
    const { reviewJob } = await job({ ...builder, fetch }, SECRET, undefined, undefined, { picturesTimeMs: 50 });
    const started = Date.now();
    await reviewJob.process(request([item(clean, ITEMS[0])]));
    assert.ok(Date.now() - started < 5_000, "the hanging picture is cut at the budget, not at the call's timeout");
    assert.ok(tries >= 2, "a second picture was tried");
    assert.equal(builder.posts.length, 1);
    const named = builder.body().items[0].pictures ?? [];
    assert.deepEqual(named.map((picture) => picture.hash), [builder.pictures[0].hash], "only the picture taken in time is named");
    assert.equal(builder.body().items[0].passed, true);
  });

  it("draws nothing and asks the model nothing once the claim is lost while the item's files arrive", async () => {
    const builder = fakeBuilder([clean], [], [], [409]);
    const fetch: typeof globalThis.fetch = async (input, init) => {
      if (String(input).includes("/storage/")) await new Promise((resolve) => setTimeout(resolve, 30));
      return builder.fetch(input, init);
    };
    const reviewer = flakyReviewer({});
    const { calls, reviewJob } = await job({ ...builder, fetch }, SECRET, reviewer, undefined, { leaseEveryMs: 1 });
    await reviewJob.process(request([item(clean, ITEMS[0])]));
    assert.deepEqual([calls.started, Object.keys(reviewer.calls).length, builder.posts.length], [0, 0, 0]);
  });

  it("asks the model nothing once the claim is lost while the item is drawn", async () => {
    // the lease is refused only once drawing starts
    const leases: number[] = [];
    const builder = fakeBuilder([clean], [], [], leases);
    const calls: RenderCalls = { started: 0 };
    const drawing = fakeRenderer(calls);
    const slow: typeof drawing = {
      ...drawing,
      forItem: async (itemId) => {
        const drawer = await drawing.forItem(itemId);
        return { ...drawer, capture: async (input, requests, signal) => (leases.push(409), await new Promise((resolve) => setTimeout(resolve, 30)), drawer.capture(input, requests, signal)) };
      }
    };
    const reviewer = flakyReviewer({});
    const { reviewJob } = await job(builder, SECRET, reviewer, undefined, { leaseEveryMs: 1, renderer: slow });
    await reviewJob.process(request([item(clean, ITEMS[0])]));
    assert.equal(calls.started, 1, "the item reached the renderer");
    assert.deepEqual([Object.keys(reviewer.calls).length, builder.pictures.length, builder.posts.length], [0, 0, 0]);
  });
});

describe("picturesOf", () => {
  const capture = (fields: Partial<CaptureRequest>, size = 512, bytes = 1_000): CaptureRecord => ({
    request: { id: "x", key: JSON.stringify(fields), view: "avatar", azimuthDegrees: 0, bodyShape: "urn:decentraland:off-chain:base-avatars:BaseMale", ...fields } as CaptureRequest,
    bytes: new Uint8Array(bytes),
    sha256: "",
    width: size,
    height: size
  });

  it("keeps, per body shape, the front view worn nearest the middle of the clip and the front view alone, never a stress frame", () => {
    const female = "urn:decentraland:off-chain:base-avatars:BaseFemale";
    const kept = picturesOf([
      capture({ timeFraction: 0.1 }),
      capture({ timeFraction: 0.45 }),
      capture({ azimuthDegrees: 90 }),
      capture({ skin: "00ff00" }),
      capture({ view: "wearable" }),
      capture({ bodyShape: female }),
      capture({ bodyShape: female }, 4096),
      capture({ view: "wearable", bodyShape: female }, 512, 3 * 1024 * 1024)
    ]);
    assert.deepEqual(kept.map(({ view, capture }) => [view, capture.request.timeFraction]), [["alone-BaseMale", undefined], ["worn-BaseFemale", undefined], ["worn-BaseMale", 0.45]]);
  });

  it("names at most as many pictures as the Builder keeps of an item", () => {
    const shapes = Array.from({ length: 12 }, (_, n) => capture({ bodyShape: `Shape${n}` }));
    assert.equal(picturesOf(shapes).length, PICTURES_PER_ITEM);
  });
});
