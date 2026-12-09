# @dcl/tiny-sdk7

A proof of concept, not published: SDK7 scenes that send the renderer the same CRDT messages
as `@dcl/sdk`, in a bundle that holds only the components the scene uses. It has no ECS
runtime. Components are plain last-write-wins stores, and each tick's changes go out as one
`crdtSendToRenderer` call. The component types and their protobuf encoders are generated from
the `.proto` files of [`library/protocol`](../protocol), so a scene keeps its type checks.
A client gets from such a scene the bytes it gets from the same scene built with `@dcl/sdk`,
so the scene needs nothing new from Bevy (native and web, with its wasm scene container),
Unity or Godot mobile. Of these, only the Bevy web client has run them so far.

```ts
import { engine, Transform, GltfContainer, ColliderLayer } from '@dcl/tiny-sdk7'

export function main() {
  const model = engine.addEntity()
  Transform.create(model, { position: { x: 8, y: 0, z: 8 } })
  GltfContainer.create(model, { src: 'assets/model.glb', visibleMeshesCollisionMask: ColliderLayer.CL_POINTER })
}
```

`tiny-sdk7 build --dir <scene>` bundles the scene's `src/index.ts` into the file its
`scene.json` names as `main`. The result is one CommonJS file that exports `onStart` and
`onUpdate` and requires only `~system/EngineApi`. As with `@dcl/sdk`, `main()` runs at the
start of the first update. `--dev` leaves the bundle unminified, with an inline source map.

## Size

`pnpm run compare` builds both scenes of this package with it and with `@dcl/sdk`
(`sdk-commands build --production`):

| scene | built with | game.js | gzip | brotli |
| --- | --- | ---: | ---: | ---: |
| simple | `@dcl/sdk` | 307.3 KB | 67.6 KB | 54.9 KB |
| simple | `@dcl/tiny-sdk7` | 5.5 KB | 2.3 KB | 2.1 KB |
| road | `@dcl/sdk` | 312.7 KB | 68.5 KB | 55.5 KB |
| road | `@dcl/tiny-sdk7` | 11.7 KB | 3.3 KB | 2.9 KB |

A scene that creates one entity with a Transform is 3.7 KB: the runtime, Transform and the
protobuf writer. Each component a scene uses adds its encoder and the writer functions it
calls; Billboard adds 350 bytes. The road's layout data is 5.4 KB of its 11.7 KB.

## The same messages as `@dcl/sdk`

The runtime keeps `@dcl/ecs`'s rules for what it does:

- Entities are numbered from 512, with the version in the upper 16 bits. A removed number
  comes back at its next version, in the order `@dcl/ecs` reuses them.
- A value is encoded when the tick is sent, not when it is set. It goes out only when its bytes
  differ from the last ones sent; `createOrReplace` and `deleteFrom` always send. Each message
  moves the entity's timestamp for that component by one.
- A tick's messages go component by component, in the order `@dcl/sdk` defines its components
  (`SEND_ORDER` in `codegen/generate.mjs`), then entity by entity in the order the tick first
  changed them. The removed entities come last.
- `onStart` sets `TouchScreenControls` on the root entity to the default `@dcl/sdk` writes,
  unless the scene set its buttons.

The tests hold these rules to `@dcl/sdk`:

- `test/stream.test.ts` builds four scenes both ways and plays each bundle against the same
  fake engine. What every update sends must be the same bytes. The scenes are `scenes/simple`,
  `scenes/road`, one entity of every component (`test/fixtures/every-component`), and changes
  across ticks (`test/fixtures/updates`): resends, deletes, removed entities and reused
  numbers.
- `test/encoders.test.ts` encodes 300 random values of every component, made from its proto,
  with this package and with `@dcl/ecs`'s ts-proto encoder. The bytes must be the same.
  `TINY_SDK7_SEED` picks other values.

## The scenes

Each scene has a `tiny` and an `sdk` folder with the same `src/index.ts`; only the import
differs.

- `scenes/simple`: a glTF cube with pointer and physics collisions, a box collider parented to
  it, and a sphere collider.
- `scenes/road`: the Genesis City road `road_20_-64` (16 parcels), ported from the hand-written
  road scenes of [decentraland/genesis-roads#1](https://github.com/decentraland/genesis-roads/pull/1).
  It has 105 static entities: road pieces, bench and seat colliders, and the seats' "Sit" hover
  (`PointerEvents` as data). Its layout, `scenes/road/layout.ts`, is generated from the
  composite genesis-roads writes. The models are not checked in:

  ```sh
  python3 scripts/generate_scene.py --ids road_20_-64 --out <dir>   # in genesis-roads
  node tools/road-scene.mjs <dir>/road_20_-64                       # here
  ```

  This writes `layout.ts` and copies `assets/roads` into both folders. Sitting and the lamps'
  night lights need systems and input, which this package does not have.

## Commands

The comparisons link the `@dcl/sdk` packages of [`js-sdk-toolchain`](../js-sdk-toolchain).
Build them first with `make install && make build` there.

```sh
pnpm install
pnpm run codegen         # src/generated from library/protocol (build and test run it when missing)
pnpm run build:scenes    # scenes/*/tiny
pnpm run test            # both tests; they build what they compare
pnpm run typecheck
pnpm run compare         # the size table above
```

## What is missing

- **Behaviour.** There are no systems, input (`pointerEventsSystem`, `inputSystem`),
  `RestrictedActions`, tweens or raycast helpers. A scene that needs them needs `@dcl/sdk`.
- **Messages from the renderer.** The runtime ignores what `crdtSendToRenderer` answers. It
  never calls `crdtGetState`, so it does not see `main.crdt` or state restored by the engine.
  Components the renderer writes (`PointerEventsResult`, `RaycastResult`, ...) are not
  generated.
- **`sendBatch`.** `@dcl/sdk` polls engine events each tick; this runtime does not. Observables
  and the events they carry are not available.
- **Helpers.** There is no `Vector3`/`Quaternion` math, `MeshRenderer.setBox` and the like,
  `Name`, `Tags` or networked entities (`SyncComponents`, `NetworkEntity`).
- **Prebuilt state.** A static scene could ship its entities as `main.crdt` and run almost no
  code. This package builds them in `main()`, so the stream can be compared message for
  message.
- **Publishing.** The package is private, its bin is not wired to `sdk-commands`, and it has no
  release workflow.
- **The order of a scene that uses an SDK system.** Such a scene defines that system's
  components earlier than `SEND_ORDER` has them. The renderer applies a tick's messages for
  different entity–component pairs independently, so only the bytes' order differs.
