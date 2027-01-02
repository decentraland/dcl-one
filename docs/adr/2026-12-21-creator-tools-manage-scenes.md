# ADR: Creator tools manage a scene from outside the world

- Status: Accepted
- Date: 2026-12-21

## Context

The Creator Hub's Place page manages one scene: its admins, bans, stream key,
screen, presenters, server logs and storage. Today a creator can do the first five
only from inside the scene, through the Admin Tools smart item.

The gatekeeper's scene-management routes accept a request only when its signed
metadata says `signer: "decentraland-kernel-scene"`. The Explorer writes that
metadata itself when a scene asks for a signed fetch (`restricted_actions`: the
`signer`, the `sceneId`, the scene's base `parcel` and the `realm`), and a scene
cannot change it. The Explorer's own system scene signs with metadata it chooses
(`SystemApi::SignRequest`), and so does the web editor host
(`library/explorer-core/features/editorHost/host/sign.ts`), which signs the
metadata its caller passes, scene-management metadata included. The signed metadata
is the client's statement, never proof: any wallet can sign it.

The gatekeeper then turns that metadata into the scene currently deployed there
(`moderation::context::Context::resolve`). The signed `sceneId` must be the active
deployment at the signed parcel, or the request answers 400. The gatekeeper next
decides on the wallet that signed: `scene_owner_or_admin_decision` and
`scene_manager_decision` in `admission/scene_policy.rs`. The signer value plays no
part in that decision. It only says where the request came from.

Two of the Place page's sections already work for a wallet signing for itself:

- **Storage** (`worlds::storage`) refuses the scene signer. It admits the world's
  owner, a `deployment` grantee whose grant covers the scene, and the LAND owner or a
  LAND manager of a Genesis parcel. It never admits a scene admin. The command-line
  tool and the storage web page use it this way.
- **Server logs** (scene insights) refuse the scene signer and a full login. They
  admit only an `insights` scoped login of at most 12 hours that grants `logs-read`,
  `executions-read` or `metrics-read`.

## Decision

A creator tool signs a scene-management request as itself:
`signer: "dcl:creator-tool"` (`CREATOR_TOOL_SIGNER` beside `SCENE_SIGNER` in
`gatekeeper::auth`). The routes below accept it as well as the scene signer.

- **Same metadata.** The request carries the same scene metadata as a scene's
  request: `realmName` (or `realm.serverName` with `realm.hostname`), `sceneId`,
  the active entity id of the place, and `parcel`, its base parcel.
- **Same rules.** It goes through the same `Context::resolve` and the same
  authority decision. Who may act does not change.
- **No plain guest sessions.** A chain with no ephemeral link signing as a
  creator tool is refused with 401. Every signed-fetch verification applies this,
  so a route that lists the signer cannot skip it. It is not a strong guarantee:
  any key holder can add an ephemeral link. It costs nothing to keep, and a guest
  address holds no scene authority anyway.
- **The Creator Hub never signs as the scene.**

| Route | Used for | Authority (unchanged) |
| --- | --- | --- |
| `POST`, `DELETE /scene-admin` | Admins | scene manager |
| `GET /scene-bans`, `GET /scene-bans/addresses` | Bans list | scene manager |
| `POST`, `DELETE /scene-bans` | Ban, unban | scene manager |
| `PUT /scene-screens` | Screen video | scene manager |
| `GET`, `POST`, `PUT`, `DELETE /scene-stream-access` | Stream key | scene manager of the key's scene |
| `GET /cast/generate-stream-link` | Stream link | scene manager of the key's scene |
| `GET /cast/presenters`, `PUT`, `DELETE /cast/presenters/{id}` | Presenters | scene manager |
| `GET /scene-admin/places` (new) | The places the wallet is an admin of | the signer itself |

A scene manager is what `scene_manager_decision` admits: the owner or an explicit
admin, or else an extended holder of the place, the addresses `/scene-admin` lists
beside the explicit admins (a World `deployment` or `streaming` grantee, a LAND
operator or its tenant). For the stream key and stream link of a World scene, a
grantee counts only when its grant covers the whole World or one of the scene's
parcels, and an explicit admin only when whoever granted it holds World-wide
authority (`streaming::world_scene_admin`).

`GET /scene-admin/places` is a new route with no upstream counterpart. It takes
the creator-tool signer only, with no scene metadata, and refuses a guest session
like the others. It answers the signer's own active grants in `social.scene_admins`
(the place key, who granted it and when), newest first and at most 1,000, and names
the world, active entity and parcels of a key that is an active world-scene
identity. No parameter names another wallet, so it never lists anyone else's
grants.

`GET /scene-admin` already accepts any signed caller. `GET /scene-screens`, which
answers any wallet, now also takes the creator-tool signer, so the Creator Hub reads
the screens it edits.

These stay as they are:

- `/cast/streamer-token` and the other token routes, where the stream key is the
  credential.
- The platform moderator routes.
- Announcements and smart item triggers. They travel on the running scene's
  message bus and need someone in the scene.

### The Creator Hub's side

- **Scene identity.** The Creator Hub reads the place's active entity id and base
  parcel from the deployment it already lists. When the gatekeeper answers that the
  signed scene is not the one deployed there (its two stale-scene 400 answers, not
  any 400), it reads the place list again and retries once. Sections that hit it
  together share one read.
- **Places a wallet only administers.** Places lists them too, with the role
  Admin, from `GET /scene-admin/places`. A Genesis grant names its base parcel,
  which Places reads from the places list; a World grant names its scene, whose
  world Places shows. Their place page shows only what a scene manager may use:
  Admins, Bans and Live. It leaves out Unpublish, Storage and Server logs, which
  the content server, storage and scene insights refuse to a scene admin.
  Without `COMMS_GATEKEEPER_URL` it asks for none.
- **Storage.** It calls storage signed by the wallet, with the world as realm and
  the base parcel, and needs no server change. Storage shows only for a scene that
  runs a Multiplayer Server.
- **Which nodes.** These sections work only against a node whose gatekeeper accepts
  the creator-tool signer. The Creator Hub names its gatekeeper and scene insights
  services in `COMMS_GATEKEEPER_URL` and `SCENE_INSIGHTS_URL`, set only for the
  dcl-one and dcl2 networks (`config/env/dcl-one.json`, `dcl2.json`). The production and development
  configurations (`prd.json`, `dev.json`) leave both empty, so there the place menu
  leaves out Admins, Bans and Live (no gatekeeper) and Server logs (no scene
  insights service), until those nodes run a gatekeeper with this change and the
  URLs are set.
- **Server logs.** Once per session it makes an `insights` scoped login with the
  three read grants. New keys are delegated by the signed-in session's own key, so
  the wallet is not asked again. A leaked scoped key reads logs and nothing else. A
  delegation is only as good as the session that signs it, so the scoped login ends
  at the sooner of 11 hours from its making (under the 12-hour limit) and the end of
  that session. It is made again before it ends, or when the session's key changes.
  In a session's last five minutes none is made, and the section asks the creator to
  sign in again. The service needs no change.
- **What it shows.** The place list holds the scenes the wallet owns, may deploy
  as a World collaborator, or manages as LAND owner or manager, and the scenes it
  is only an admin of (above). Storage, which never admits a scene admin, is never
  offered on those. The server's answer is final: a 401 or 403 turns the section
  read-only with the reason.

## Alternatives

- **Sign as the scene from the Creator Hub.** This works today, since the decision
  is on the wallet. It is rejected because every in-world action and every desktop
  action would read the same in the gatekeeper. That breaks the one fact the scene
  signer states: that the Explorer built this context from a running scene.
- **Routes keyed by place id, with no scene metadata.** This would need a second
  resolver path from a place id to its current deployment. The current resolver
  already binds the request to the active deployment and refuses a stale one.
- **A scoped login for moderation, like scene insights.** It would limit what a
  leaked desktop key can do, but it costs a wallet signature each session for a key
  that already holds a full login. It remains a follow-up if a narrower credential is
  wanted.

## Consequences

- One signer constant and the allow-lists of the handlers above change, and one
  route, `GET /scene-admin/places`, is added. The database gains one partial index,
  `social.scene_admins_admin_idx`, for that route. Nothing changes in the Explorer
  or the authority rules.
- The gatekeeper can tell an in-world action from a desktop one by the signer.
- Tests show that each route listed accepts the creator-tool signer for the same
  wallets it accepts from a scene and refuses the same others. They also show that
  a guest creator-tool request is refused, also on a route that lists the signer
  itself, and that a stale `sceneId` still answers 400.
- The Admin Tools smart item keeps working unchanged. Both surfaces read and write
  the same grants, bans and keys, so a change made in one shows in the other.
