import { AvatarShape, engine, Entity, Material, MaterialTransparencyMode, MeshCollider, MeshRenderer, Transform } from '@dcl/sdk/ecs'
export * from '@dcl/sdk'

// The page's overlay teleports the player to a pad at the scene's edge, and the pad chooses the load.
// The spawn points of build-scene.mjs are the same pads.
type Load = { x: number; crowd: number; layers: number }
const PAD_Z = 8
const PADS: Load[] = [
  { x: 98, crowd: 0, layers: 0 }, { x: 118, crowd: 80, layers: 0 },
  { x: 138, crowd: 0, layers: 160 }, { x: 158, crowd: 80, layers: 160 },
]

const SIZE = 256
const CENTRE = SIZE / 2
const WEARABLE = 'urn:decentraland:off-chain:base-avatars:'
const OUTFIT = ['eyebrows_00', 'mouth_00', 'eyes_00', 'blue_tshirt', 'brown_pants', 'classic_shoes', 'cornrows'].map(name => WEARABLE + name)

let wanted = PADS[0]

function box(x: number, y: number, z: number, sx: number, sy: number, sz: number, shade: number, solid: boolean) {
  const entity = engine.addEntity()
  Transform.create(entity, { position: { x, y, z }, scale: { x: sx, y: sy, z: sz } })
  MeshRenderer.setBox(entity)
  if (solid) MeshCollider.setBox(entity)
  Material.setPbrMaterial(entity, { albedoColor: { r: shade, g: shade * 1.1, b: shade * 1.25, a: 1 }, metallic: 0 })
}

// Transparent planes in front of the camera: every one is blended over the whole screen.
const planes: Entity[] = []
function matchLayers() {
  while (planes.length > wanted.layers) engine.removeEntity(planes.pop()!)
  for (let i = 0; i < 64 && planes.length < wanted.layers; i++) {
    const plane = engine.addEntity()
    Transform.create(plane, {
      parent: engine.CameraEntity,
      position: { x: 0, y: 0, z: 1.2 + planes.length * 0.0002 },
      scale: { x: 6, y: 4, z: 1 },
    })
    MeshRenderer.setPlane(plane)
    Material.setPbrMaterial(plane, {
      albedoColor: { r: 0.8, g: 0.6, b: 0.8, a: 0.0002 },
      transparencyMode: MaterialTransparencyMode.MTM_ALPHA_BLEND, metallic: 0, roughness: 1,
    })
    planes.push(plane)
  }
}

// Avatars that walk in circles. The oldest leaves and a new one arrives all the time, as in a busy plaza.
type Walker = { entity: Entity; x: number; z: number; phase: number }
const crowd: Walker[] = []
let born = 0
let time = 0
let nextChange = 0
function addWalker() {
  const n = born++
  const x = CENTRE - 14 + (n % 8) * 4
  const z = 24 + (Math.floor(n / 8) % 12) * 4
  const entity = engine.addEntity()
  Transform.create(entity, { position: { x, y: 0.04, z } })
  AvatarShape.create(entity, {
    id: `walker-${n}`, name: '', bodyShape: WEARABLE + 'BaseMale', wearables: OUTFIT, emotes: [],
    skinColor: { r: 0.78, g: 0.53, b: 0.26 }, hairColor: { r: 0.35, g: 0.24, b: 0.15 }, eyeColor: { r: 0.25, g: 0.2, b: 0.15 },
    expressionTriggerId: '', expressionTriggerTimestamp: 0,
  })
  crowd.push({ entity, x, z, phase: (n * 0.7) % 6.28 })
}
function matchCrowd() {
  while (crowd.length > wanted.crowd) engine.removeEntity(crowd.shift()!.entity)
  if (time < nextChange) return
  if (crowd.length < wanted.crowd) {
    addWalker()
    nextChange = time + 0.08
  } else if (wanted.crowd > 0) {
    engine.removeEntity(crowd.shift()!.entity)
    nextChange = time + 0.8
  }
}

export function main() {
  box(CENTRE, -0.05, CENTRE, SIZE, 0.1, SIZE, 0.42, true)
  for (const { x } of PADS) box(x, 0.006, PAD_Z, 1.6, 0.01, 1.6, 0.9, false)
  for (let i = 1; i < 16; i++) {
    // Lines on the floor and posts at the sides make a stop easy to see.
    box(CENTRE, 0.005, i * 16, SIZE, 0.01, 0.15, 0.75, false)
    box(i * 16, 0.005, CENTRE, 0.15, 0.01, SIZE, 0.75, false)
    for (const x of [CENTRE - 40, CENTRE + 40]) box(x, 1.5, i * 16, 0.4, 3, 0.4, 0.2, false)
  }

  engine.addSystem(dt => {
    time += dt
    const player = Transform.getOrNull(engine.PlayerEntity)?.position
    const pad = player && PADS.find(({ x }) => Math.hypot(player.x - x, player.z - PAD_Z) < 0.8)
    if (pad && pad !== wanted) {
      wanted = pad
      console.log(`load: crowd ${pad.crowd}, layers ${pad.layers}`)
    }
    matchLayers()
    matchCrowd()
    for (const walker of crowd) {
      const angle = time * 0.9 + walker.phase
      const transform = Transform.getMutable(walker.entity)
      transform.position = { x: walker.x + Math.sin(angle) * 1.4, y: 0.04, z: walker.z + Math.cos(angle) * 1.4 }
      transform.rotation = { x: 0, y: Math.sin((angle + Math.PI / 2) / 2), z: 0, w: Math.cos((angle + Math.PI / 2) / 2) }
    }
  })
}
