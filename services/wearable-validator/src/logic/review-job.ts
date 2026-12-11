/**
 * The validation job: it claims the oldest open request of a collection published in the Builder, holds the claim's
 * lease while it fetches, checks, renders and reviews each item, stores each item's pictures under the claim, and posts
 * one verdict for the collection that names them. With nothing to claim it waits and asks again.
 */
import { setTimeout as delay } from "node:timers/promises";
import type { ILoggerComponent } from "@well-known-components/interfaces";
import { fixes, manifest, registry, validate, type CaptureRecord, type Finding, type Input, type Result, type Reviewer } from "@dcl-regenesislabs/wearable-validator";
import type { IBuilderComponent } from "../adapters/builder.js";
import type { IRendererComponent } from "../adapters/renderer.js";
import { runCodeChecks } from "./code-checks.js";
import { InvalidReviewRequest, parseReviewRequest, summarizeRequest, type RequestSummary, type ReviewItem, type ValidationRequest } from "./review-request.js";

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const CODE_CHECKS_TIMEOUT_MS = 120_000;
// builder::validator::LEASE_LIMIT: past it the lease cannot be extended and the verdict settles nothing
const LEASE_LIMIT_MS = 2 * 60 * 60_000;
// what is kept of the lease limit for the verdict's own post
const VERDICT_MARGIN_MS = 5 * 60_000;
// a third of builder::validator::LEASE, so one failed extension still leaves the lease standing
export const LEASE_EVERY_MS = 10 * 60_000;
const MAX_CLAIM_BACKOFF_MS = 15 * 60_000;
export const STOPPED_BEFORE_ITEM = "The job stopped before it reached this item.";
export const STOPPED_IN_ITEM = "The job stopped before it finished this item.";
// AbortSignal.timeout fires at once past setTimeout's limit
const MAX_TIMER_MS = 2 ** 31 - 1;
// the checks that need the renderer or the model: run after the code checks, with both
const MODEL_CHECKS = registry.filter((check) => check.group === "rendering" || check.group === "code").map((check) => check.name);
// a model check the model did not answer — its row is errored and `retryable`: the call failed, timed out or was rate
// limited, or the answer could not be read — is asked again after each of these waits, on the views already rendered.
// An inconclusive answer, no model, a request over budget or an unavailable model is never asked again: the same
// question would end the same way. Configurable as VISUAL_RETRY_DELAYS_MS; the library adapter's ai.maxRetries (0) is
// the SDK's own retry inside one call and stays off, so this is the only retry policy.
export const VISUAL_RETRY_DELAYS_MS = [10_000, 30_000];
// builder::validator::pictures: what one picture and one item's pictures may be
const PICTURE_MAX_BYTES = 2 * 1024 * 1024;
const PICTURE_MAX_SIDE = 2048;
export const PICTURES_PER_ITEM = 8;
// one item's pictures, retries included: eight pictures retried to the end would take most of the verdict's margin
const PICTURES_TIME_MS = 2 * 60_000;
// the file an item's finding points at starts with its body shape's folder: `male/shirt.glb` or `"male/shirt.glb" › Albedo`
const BODY_SHAPE = /^"?(male|female)\//i;

export interface ItemFinding {
  /** Rule-book id, e.g. M-01. */
  rule: string;
  check: string;
  severity: Finding["severity"];
  message: string;
  where?: string;
  bodyShape?: "male" | "female";
  measured?: number;
  limit?: number;
  fix?: string;
  docs?: string;
}

/** One item's result, for the content hash it was validated at. */
export interface ItemResult {
  itemId: string;
  contentHash: string;
  /** null: no verdict, with nothing failed — the item could not be validated, a visual check was not answered, or some checks cannot measure this kind of item. */
  passed: boolean | null;
  findings: ItemFinding[];
  /** What the model saw, one line per visual check it answered. */
  visualSummary?: string;
  /** Undecided because the validator cannot judge this kind of item, not because something went wrong. */
  unsupported?: boolean;
  /** Why the item could not be validated. */
  error?: string;
  /** The views of the item stored under the claim, by hash: what curators look at beside the findings. */
  pictures?: ItemPicture[];
}

export interface ItemPicture {
  hash: string;
  /** Which view: worn-<body shape> or alone-<body shape>. */
  view: string;
}

/** What the Builder receives: the collection's verdict and one result per item. */
export interface CollectionResultBody {
  validationId: string;
  /** The claim the verdict was reached under: only the request's current claim settles it. */
  claimId: string;
  collectionId: string;
  /** passed: every item passed · rejected: every item decided, one or more failed · error: some item undecided. */
  verdict: "passed" | "rejected" | "error";
  /** error only: every undecided item is one the validator cannot judge. */
  reason?: "unsupported";
  /** error only: sending the same collection again may decide it. */
  retryable?: boolean;
  rulesVersion: string;
  items: ItemResult[];
}

export interface ReviewJobComponents {
  logs: ILoggerComponent;
  builder: IBuilderComponent;
  renderer: IRendererComponent;
  reviewer: Reviewer;
  /** Waits before asking unanswered model checks again, one retry each (default VISUAL_RETRY_DELAYS_MS); [] turns retries off. */
  visualRetryDelaysMs?: number[];
  /** Waits `ms`, or less once `signal` aborts (stop() was called). Tests pass one that returns at once. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** How often the claim's lease is extended while its collection is in hand (default LEASE_EVERY_MS). */
  leaseEveryMs?: number;
  /** How long after its claim a collection may be worked on (default: the lease limit less a margin for the verdict). */
  claimTimeMs?: number;
  /** How long one item's pictures may take to store, within the claim's time (default PICTURES_TIME_MS). */
  picturesTimeMs?: number;
}

export interface RunOptions {
  /** The wait after a claim that found nothing; failed claims back off from it. */
  pollIntervalMs: number;
}

const numeric = (value: number | string | undefined): number | undefined => (typeof value === "number" ? value : undefined);

/** VISUAL_RETRY_DELAYS_MS as the job reads it: comma-separated whole milliseconds; empty turns retries off; unset is the default. */
export function visualRetryDelays(value: string | undefined): number[] {
  if (value === undefined) return VISUAL_RETRY_DELAYS_MS;
  if (value.trim() === "") return [];
  const delays = value.split(",").map((part) => (/^\s*\d+\s*$/.test(part) ? Number(part) : NaN));
  if (delays.some((ms) => !Number.isSafeInteger(ms))) throw new Error(`VISUAL_RETRY_DELAYS_MS must be comma-separated whole milliseconds, such as 10000,30000, or empty for no retries; got "${value}".`);
  return delays;
}

/** The checks worth asking the model again: unanswered, and the library says another try may answer them. */
const unanswered = (visual: Result): string[] => visual.checks.filter((row) => row.status === "errored" && row.retryable).map((row) => row.check);

function itemFinding(finding: Finding): ItemFinding {
  const shape = BODY_SHAPE.exec(finding.where ?? "")?.[1]?.toLowerCase() as ItemFinding["bodyShape"];
  return {
    rule: finding.rule,
    check: finding.check,
    severity: finding.severity,
    message: finding.message,
    ...(finding.where ? { where: finding.where } : {}),
    ...(shape ? { bodyShape: shape } : {}),
    ...(numeric(finding.measured) !== undefined ? { measured: numeric(finding.measured) } : {}),
    ...(numeric(finding.limit) !== undefined ? { limit: numeric(finding.limit) } : {}),
    ...(fixes[finding.check] ? { fix: fixes[finding.check] } : {}),
    docs: finding.docs
  };
}

/** The visual checks' verdict: failed if any row failed, passed when every row passed or only warned, else none. */
function visualVerdict(visual: Result): boolean | null {
  if (visual.passed !== null) return visual.passed;
  if (visual.checks.every((row) => row.status === "passed" || row.status === "warning")) return true;
  return visual.checks.some((row) => row.status === "failed") ? false : null;
}

/** The view a picture names, in the characters the Builder takes for it. */
const viewName = (kind: "worn" | "alone", bodyShape: string): string => `${kind}-${bodyShape.split(":").pop() ?? bodyShape}`.replace(/[^A-Za-z0-9.:_+-]/g, "-").slice(0, 64);

/**
 * The views worth keeping of an item: per body shape, the front view worn (the plain pose for a wearable, the middle of
 * the clip for an emote; never a green-skin stress frame) and the front view of the item alone, within the Builder's
 * bounds for a picture.
 */
export function picturesOf(captures: CaptureRecord[]): { view: string; capture: CaptureRecord }[] {
  const distance = (capture: CaptureRecord): number => (capture.request.timeFraction === undefined ? 0 : Math.abs(capture.request.timeFraction - 0.5));
  const best = new Map<string, { view: string; capture: CaptureRecord }>();
  for (const capture of captures) {
    const { request } = capture;
    if (request.azimuthDegrees !== 0 || request.skin) continue;
    if (capture.bytes.byteLength > PICTURE_MAX_BYTES || capture.width > PICTURE_MAX_SIDE || capture.height > PICTURE_MAX_SIDE) continue;
    const view = viewName(request.view === "avatar" ? "worn" : "alone", request.bodyShape);
    const current = best.get(view);
    if (!current || distance(capture) < distance(current.capture)) best.set(view, { view, capture });
  }
  return [...best.values()].sort((a, b) => a.view.localeCompare(b.view)).slice(0, PICTURES_PER_ITEM);
}

export function itemResult(item: ReviewItem, gate: Result, visual: Result): ItemResult {
  // no verdict from the code checks is no verdict for the item: a facial feature without errors (it is PNGs, no model
  // check can measure it) stays undecided; with an error the code checks already said false
  const passed = gate.passed === false ? false : gate.passed === null ? null : visualVerdict(visual);
  const rows = [...gate.checks, ...visual.checks];
  // undecided only because some checks cannot measure this kind of item, with nothing failed or unanswered: a person
  // decides, and sending it again would answer the same
  const unsupported = passed === null && rows.some((row) => row.status === "skipped" && row.coverage === "missing") && !rows.some((row) => row.status === "failed" || row.status === "errored");
  const visualRows = visual.checks;
  // a visual row the model answered carries its summary as the measured value
  const visualSummary = visualRows.filter((row) => row.review && row.measured && row.status !== "errored" && row.status !== "skipped").map((row) => `${row.check}: ${row.measured}`).join("\n");
  return {
    itemId: item.itemId,
    contentHash: item.contentHash,
    passed,
    findings: [...gate.findings, ...visual.findings].map(itemFinding),
    ...(visualSummary ? { visualSummary } : {}),
    ...(unsupported ? { unsupported } : {})
  };
}

/**
 * The first visual run with the checks asked again replacing theirs: their rows and their findings. A view is the
 * capture it was requested as (its request key): the retry is handed the first run's views and returns them, so only a
 * view the first run never drew is added, and none is listed twice. `passed` is null, as for any subset of the checks:
 * the item's verdict comes from the merged rows (visualVerdict).
 */
export function mergeVisual(first: Result, again: Result): Result {
  const redone = new Map(again.checks.map((row) => [row.check, row]));
  const checks = first.checks.map((row) => redone.get(row.check) ?? row);
  const findings = [...first.findings.filter((finding) => !redone.has(finding.check)), ...again.findings];
  const drawn = new Set(first.captures.map((capture) => capture.request.key));
  const captures = [...first.captures, ...again.captures.filter((capture) => !drawn.has(capture.request.key))];
  return {
    passed: null,
    checks,
    findings,
    captures,
    summary: {
      errors: findings.filter((f) => f.severity === "error").length,
      warnings: findings.filter((f) => f.severity === "warning").length,
      checked: checks.filter((row) => row.status !== "skipped").length,
      skipped: checks.filter((row) => row.status === "skipped").length
    }
  };
}

export function collectionResult(request: ValidationRequest, items: ItemResult[]): CollectionResultBody {
  const base = { validationId: request.validationId, claimId: request.claimId, collectionId: request.collectionId, rulesVersion: manifest.version, items };
  const undecided = items.filter((item) => item.passed === null);
  if (undecided.length === 0) return { ...base, verdict: items.some((item) => item.passed === false) ? "rejected" : "passed" };
  return undecided.every((item) => item.unsupported) ? { ...base, verdict: "error", reason: "unsupported", retryable: false } : { ...base, verdict: "error", retryable: true };
}

export function createReviewJob(components: ReviewJobComponents) {
  const { logs, builder, renderer, reviewer } = components;
  const retryDelaysMs = components.visualRetryDelaysMs ?? VISUAL_RETRY_DELAYS_MS;
  const sleep = components.sleep ?? ((ms: number, signal: AbortSignal) => delay(ms, undefined, { signal }).catch(() => {}));
  const leaseEveryMs = components.leaseEveryMs ?? LEASE_EVERY_MS;
  const claimTimeMs = components.claimTimeMs ?? LEASE_LIMIT_MS - VERDICT_MARGIN_MS;
  const picturesTimeMs = components.picturesTimeMs ?? PICTURES_TIME_MS;
  const log = logs.getLogger("review-job");
  let stopping = false;
  // stop() aborts it: a wait before a retry ends at once
  const stopped = new AbortController();
  // process() sets both: a retry is started only if it fits in what is left of the claim's time, and not once the
  // claim is lost
  let deadline = Infinity;
  let claim: AbortSignal | undefined;

  /** Why the checks are not asked again now, or undefined when they are. */
  function noRetry(checks: string[], delayMs: number): string | undefined {
    if (stopping) return "the job is stopping";
    if (claim?.aborted) return "the claim was lost";
    // the checks run in series, and in a provider slowdown each call lasts the adapter's whole timeout: a retry is
    // started only if its wait plus that worst case ends before the runtime budget does
    if (Date.now() + delayMs + checks.length * manifest.ai.timeoutMs > deadline) return "the runtime budget left is too short";
    return undefined;
  }

  /**
   * Renders and reviews one item. A model check left unanswered is asked again, reusing the views already drawn, so
   * one failed call does not leave the item without a verdict; a render that may pass on another run is drawn again.
   * Rejects once `cut` aborts while it draws or asks the model; a wait it cuts ends the retries with the answers in hand.
   */
  async function renderAndReview(item: ReviewItem, input: Input, cut: AbortSignal): Promise<Result> {
    cut.throwIfAborted();
    const drawer = await renderer.forItem(item.itemId);
    try {
      let visual = await validate(input, { checks: MODEL_CHECKS, services: { renderer: drawer, reviewer }, signal: cut });
      for (const delayMs of retryDelaysMs) {
        const checks = unanswered(visual);
        if (checks.length === 0) break;
        const skip = noRetry(checks, delayMs);
        if (skip) {
          log.warn("not asking the model again", { item: item.itemId, checks: checks.join(","), reason: skip });
          break;
        }
        log.info("asking the model again", { item: item.itemId, checks: checks.join(","), afterMs: delayMs });
        await sleep(delayMs, cut);
        if (cut.aborted) break;
        visual = mergeVisual(visual, await validate(input, { checks, services: { renderer: drawer, reviewer }, captures: visual.captures, signal: cut }));
      }
      const stillUnanswered = visual.checks.filter((row) => row.status === "errored").map((row) => `${row.check}${row.retryable ? "" : " (not retryable)"}`);
      if (stillUnanswered.length) log.warn("model checks still unanswered", { item: item.itemId, checks: stillUnanswered.join(",") });
      return visual;
    } finally {
      await drawer.stop().catch(() => {});
    }
  }

  /**
   * Stores the item's pictures under the claim and names the ones the Builder took. A picture refused is left out,
   * not a reason to fail the item; a claim the Builder no longer holds stops the work. Once the job is stopping or the
   * item's time for pictures (`picturesTimeMs`, never past the claim's time) is spent, the pictures left are skipped.
   */
  async function storePictures(request: ValidationRequest, item: ReviewItem, captures: CaptureRecord[], lost: AbortController): Promise<ItemPicture[]> {
    const stored: ItemPicture[] = [];
    const end = Math.min(Date.now() + picturesTimeMs, deadline);
    const cut = AbortSignal.any([stopped.signal, lost.signal, AbortSignal.timeout(Math.max(0, end - Date.now()))]);
    const pictures = picturesOf(captures);
    for (const [n, { view, capture }] of pictures.entries()) {
      if (lost.signal.aborted) break;
      if (cut.aborted || Date.now() >= end) {
        log.warn("pictures skipped", { item: item.itemId, skipped: pictures.length - n, reason: stopping ? "the job is stopping" : "the time for pictures is spent" });
        break;
      }
      try {
        const hash = await builder.uploadPicture(request.validationId, request.claimId, item.itemId, capture.bytes, cut);
        if (hash === "lost") {
          log.warn("claim lost: the work stops", { validation: request.validationId, claim: request.claimId });
          lost.abort();
          break;
        }
        if (!stored.some((picture) => picture.hash === hash)) stored.push({ hash, view });
      } catch (error) {
        if (!cut.aborted) log.warn("could not store a picture", { item: item.itemId, view, reason: reasonOf(error) });
      }
    }
    return stored;
  }

  /**
   * One item's result, naming the pictures stored of it. A lost claim, a stop or the end of the claim's time cuts the
   * item's work, so the items already finished still reach the verdict; a cut item is undecided.
   */
  async function validateItem(request: ValidationRequest, item: ReviewItem, lost: AbortController): Promise<ItemResult> {
    const started = Date.now();
    const cut = AbortSignal.any([lost.signal, stopped.signal, AbortSignal.timeout(Math.min(Math.max(0, deadline - started), MAX_TIMER_MS))]);
    try {
      const files = await builder.fetchFiles(item, cut);
      // the entity mode: metadata, the files, and the hash each file was published under, so content integrity is checked too
      const input: Input = { files, metadata: item.metadata, content: Object.entries(item.contents).map(([file, hash]) => ({ file, hash })) };
      const gate = await runCodeChecks(input, { signal: cut, onProgress: () => {}, timeoutMs: CODE_CHECKS_TIMEOUT_MS });
      // curators look at the views whatever the code checks said, as a standalone run on the site does
      const visual = await renderAndReview(item, input, cut);
      const result = itemResult(item, gate, visual);
      const pictures = await storePictures(request, item, visual.captures, lost);
      log.info("item validated", { item: item.itemId, passed: String(result.passed), pictures: pictures.length, ms: Date.now() - started });
      return pictures.length ? { ...result, pictures } : result;
    } catch (error) {
      if (cut.aborted && !lost.signal.aborted) {
        log.warn("item cut", { item: item.itemId, reason: stopping ? "the job is stopping" : "the claim's time is spent", ms: Date.now() - started });
        return { itemId: item.itemId, contentHash: item.contentHash, passed: null, findings: [], error: STOPPED_IN_ITEM };
      }
      const reason = error instanceof Error ? error.message : String(error);
      log.warn("item could not be validated", { item: item.itemId, reason });
      return { itemId: item.itemId, contentHash: item.contentHash, passed: null, findings: [], error: reason };
    }
  }

  /** A request it cannot act on settles as an error a curator takes, when it names enough to post one. */
  async function refuse(summary: RequestSummary): Promise<void> {
    const { validationId, claimId, collectionId } = summary;
    if (!validationId || !claimId || !collectionId) return;
    const body: CollectionResultBody = { validationId, claimId, collectionId, verdict: "error", retryable: false, rulesVersion: manifest.version, items: [] };
    await builder.postResult(collectionId, body).catch((error: unknown) => log.warn("could not post the refusal", { validation: validationId, reason: reasonOf(error) }));
  }

  /**
   * Validates one claimed request and posts its verdict. The lease is extended every `leaseEveryMs` until then; once
   * the Builder says the claim is no longer current the work stops and nothing is posted. Once the job is stopping, or
   * the claim's time is spent, the item in hand and the items not reached are undecided and the verdict asks to be sent
   * again.
   */
  async function process(value: unknown): Promise<void> {
    deadline = Date.now() + claimTimeMs;
    const summary = summarizeRequest(value);
    const named = { collection: summary.collectionId ?? "unknown", validation: summary.validationId ?? "unknown", claim: summary.claimId ?? "unknown", items: summary.items ?? 0 };
    log.info("request claimed", named);
    let request: ValidationRequest;
    try {
      request = parseReviewRequest(value);
    } catch (error) {
      if (!(error instanceof InvalidReviewRequest)) throw error;
      // never dropped unseen: the error verdict hands the collection to a curator
      log.error("request refused: not validated", { ...named, reason: error.message });
      await refuse(summary);
      return;
    }
    const lost = new AbortController();
    claim = lost.signal;
    const extend = async (): Promise<void> => {
      try {
        if ((await builder.extend(request.validationId, request.claimId)) === "lost" && !lost.signal.aborted) {
          log.warn("claim lost: the work stops", { validation: request.validationId, claim: request.claimId });
          lost.abort();
        }
      } catch (error) {
        log.warn("could not extend the lease", { validation: request.validationId, reason: reasonOf(error) });
      }
    };
    const lease = setInterval(() => void extend(), leaseEveryMs);
    try {
      const started = Date.now();
      const items: ItemResult[] = [];
      for (const item of request.items) {
        if (lost.signal.aborted) break;
        // the claim's timer may fire a moment before Date.now() reaches the deadline: past a cut item none is started
        if (stopping || Date.now() >= deadline || items.at(-1)?.error === STOPPED_IN_ITEM) {
          items.push({ itemId: item.itemId, contentHash: item.contentHash, passed: null, findings: [], error: STOPPED_BEFORE_ITEM });
          continue;
        }
        items.push(await validateItem(request, item, lost));
      }
      if (lost.signal.aborted) return;
      const body = collectionResult(request, items);
      await builder.postResult(request.collectionId, body);
      const unfinished = items.filter((entry) => entry.error === STOPPED_BEFORE_ITEM || entry.error === STOPPED_IN_ITEM).length;
      const outcome = { validation: request.validationId, collection: request.collectionId, items: items.length, verdict: body.verdict, ms: Date.now() - started };
      if (unfinished) log.warn("collection not finished: the verdict asks to be sent again", { ...outcome, unfinished });
      else log.info("collection validated", outcome);
    } catch (error) {
      // the lease lapses and the Builder hands the request to a later claim
      log.warn("could not post the verdict", { validation: request.validationId, reason: reasonOf(error) });
    } finally {
      clearInterval(lease);
      claim = undefined;
    }
  }

  /** Claims and validates requests one at a time until stop() is called. */
  async function run(options: RunOptions): Promise<void> {
    let failures = 0;
    while (!stopping) {
      let claimed: unknown;
      try {
        claimed = await builder.claim();
        failures = 0;
      } catch (error) {
        failures++;
        const waitMs = Math.min(options.pollIntervalMs * 2 ** (failures - 1), MAX_CLAIM_BACKOFF_MS);
        log.warn("could not claim", { failures, waitMs, reason: reasonOf(error) });
        await sleep(waitMs, stopped.signal);
        continue;
      }
      if (claimed === undefined) {
        await sleep(options.pollIntervalMs, stopped.signal);
        continue;
      }
      try {
        await process(claimed);
      } catch (error) {
        log.error("the request failed", { reason: reasonOf(error) });
      }
    }
    log.info("stopped");
  }

  return {
    process,
    run,
    /** The item in hand is cut and the verdict is posted with what is finished; no claim is made after it. */
    stop(): void {
      stopping = true;
      stopped.abort();
    }
  };
}
