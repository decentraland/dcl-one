# Builder integration

The builder records a validation request when a standard collection is published or a creator submits changes to
one; the job pulls it ([decision](../../../docs/adr/2026-11-21-builder-validator-pulls-reviews.md)). The node owns the
request table, the leases, the retries and the expiry (`services/catalyst/docs/builder.md`); the job owns nothing but
the claim in hand. Every call goes to the job's configured `BUILDER_API_URL`, never to an address a request names.

```
job ── POST /v1/validator/claims ──────────────────────────▶ 204, or a claimed request
    ── GET  /v1/storage/contents/<hash> ───────────────────▶ each item's files
    ── POST /v1/validator/claims/<validationId>/lease ─────▶ every 10 minutes while it works
    ── POST /v1/validator/claims/<validationId>/pictures ──▶ each item's views, answered by hash
    ── POST /v1/collections/<collectionId>/validation-result ▶ one verdict, which settles the request
```

The validator routes refuse unless the node has `WEARABLE_VALIDATOR_CALLBACK_SECRET` and the `builder` flags document
(with the node's overrides) turns `builder-auto-curation` on; with `CREATE_WRITES_ENABLED` off they answer 503.

## Signing

Every call but the file reads carries:

- `x-wearable-validator-timestamp`: milliseconds since the epoch, within 5 minutes of the node's clock;
- `x-wearable-validator-signature`: `sha256=` and the hex HMAC-SHA256, keyed with the shared secret, of
  `<timestamp>.<METHOD>.<path>.<raw body>`, where the path is the one requested, without its query.

The node refuses a signature it has seen, so each call is signed anew. A bad signature, the feature off and a replay
all answer the same 401. `services/catalyst/tests/fixtures/validator-signature/vectors.json` holds vectors both sides test.

## The claim

`POST /v1/validator/claims` with `{}` answers 204 when no request is open, or the oldest one, newly claimed:

```json
{
  "ok": true,
  "data": {
    "validationId": "<uuid>",
    "claimId": "<uuid, new for every claim>",
    "collectionId": "<uuid>",
    "items": [
      {
        "itemId": "<uuid>",
        "contentHash": "<the item's content hash at the claim>",
        "metadata": { "…": "the entity metadata the builder would deploy (@dcl/schemas shape)" },
        "contents": { "male/shirt.glb": "<hash>", "thumbnail.png": "<hash>" }
      }
    ]
  }
}
```

- 1 to 50 items, each with 1 to 256 files (`path → hash`); paths are relative and stay inside the item. An emote is
  told by `metadata.emoteDataADR74`.
- The renderer is given the item's `data` (or `emoteDataADR74`) as the builder would deploy it, and the hash
  `contents` gives each model file, which is how a model's spring bone parameters (`data.springBones`) are found.
- The claim lasts 30 minutes. `POST …/claims/<validationId>/lease` with `{"claimId"}` extends it 30 minutes from now,
  up to two hours after the claim, and answers `{"leaseUntil"}`; 409 means the claim is no longer the request's
  current one, and the job stops without posting. The job works on a claim for two hours less five minutes kept for
  the verdict: an item still in hand then is cut, and the verdict names it and the items not reached undecided, with
  `retryable: true`.
- A lease that lapses frees the request for another claim, after a backoff. A request is claimed at most three times;
  one not settled in seven days expires with a notice to the curators.
- A claim the job cannot act on (it does not match this shape) is answered with an `error` verdict, `retryable: false`,
  when it names its ids, and is logged.

## Files

`GET /v1/storage/contents/<hash>` for each file, unsigned: a request is made only for a published collection, whose
files are public. The job caps an item's files at `MAX_UPLOAD_BYTES` (32 MB).

## Pictures

`POST …/claims/<validationId>/pictures` with `{"claimId", "itemId", "picture": "<base64 PNG>"}` answers
`{"hash"}`, or 409 when the claim is no longer current. The node keeps them only for the claim's current items, as PNG
by its header (signature and IHDR), within its bounds (2 MiB and 2,048 px a picture, 8 an item, 400 and 128 MiB a claim), readable by the collection's
creator and the committee. Pictures are deleted with their request about 30 days after it settles; the review timeline
keeps their hashes, so its older links to pictures answer 404. A picture refused for another reason is left out of the
verdict; the item is still judged.
A timeout, 408, 429 or 5xx is asked again after 1, 2, 4 and 8 s, but an item's pictures get two minutes in all, never
past the claim's time less the verdict's margin: once that is spent, the job is stopping or the claim is lost, the
pictures left are skipped and the verdict names fewer.

## The verdict

`POST /v1/collections/<collectionId>/validation-result`:

```json
{
  "validationId": "<as claimed>",
  "claimId": "<as claimed>",
  "collectionId": "<as claimed>",
  "verdict": "rejected",
  "rulesVersion": "0.9.0",
  "items": [
    {
      "itemId": "<uuid>",
      "contentHash": "<as claimed>",
      "passed": false,
      "findings": [
        { "rule": "S-05", "check": "file-size", "severity": "error", "message": "…", "bodyShape": "male", "measured": 4228654, "limit": 3145728, "fix": "…", "docs": "https://…" }
      ],
      "visualSummary": "thumbnail-honesty: Compared the thumbnail with 12 rendered views. …",
      "pictures": [{ "hash": "<hash>", "view": "worn-male" }]
    }
  ]
}
```

- `verdict`: `passed` when every item passed; `rejected` when every item is decided and one or more failed; `error`
  when an item is undecided (`passed: null`).
- With `error`: `reason: "unsupported"` and `retryable: false` when every undecided item is one the validator cannot
  judge, so a curator decides; otherwise `retryable: true`, and the node frees the request for another claim after its
  backoff.
- An item that could not be validated carries `error` with the reason; the others are still reported.
- `measured` and `limit` are present only as numbers, and `measured > limit` is not a failure on its own: read
  `severity`. A `warning` may exceed its limit (a triangle count within its warning margin, for one).
- Only the request's current claim settles it. The node judges staleness by the hashes its claim recorded, never by
  the ones the verdict reports.
- On a network error, a 5xx, a 408 or a 429 the job tries again after 1, 2, 4 and 8 seconds; any other answer is
  final.
