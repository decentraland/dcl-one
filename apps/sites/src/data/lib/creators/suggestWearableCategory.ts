import type { BufferGeometry, Object3D, ThreeModules } from './three'
import { WearableCategory } from '@dcl/schemas'

const LANDMARK_BONES = {
  head: ['head', 'neck'],
  // `forearm` is listed explicitly (rather than relying on `'forearm'.includes('arm')`)
  // to make the design choice intentional: the forearm is treated as part of the upper
  // body so sleeved garments like shirts and jackets classify as `upper_body`.
  spine: ['spine', 'chest', 'shoulder', 'arm', 'forearm'],
  legs: ['upleg', 'leg', 'knee'],
  feet: ['foot', 'toebase', 'toe'],
  hands: ['hand', 'finger', 'thumb']
}

type AvatarRegion = keyof typeof LANDMARK_BONES

const DOMINANT_REGION_THRESHOLD = 0.6

const REGION_TO_CATEGORY: Record<AvatarRegion, WearableCategory> = {
  // Default head category is `hat`. We deliberately do NOT over-fit to helmet/top_head/hair:
  // those are visually distinct sub-types the creator should confirm.
  head: WearableCategory.HAT,
  spine: WearableCategory.UPPER_BODY,
  legs: WearableCategory.LOWER_BODY,
  feet: WearableCategory.FEET,
  hands: WearableCategory.HANDS_WEAR
}

function normalizeBoneName(boneName: string): string {
  return boneName
    .toLowerCase()
    .replace(/^avatar[_-]?/, '')
    .replace(/^(left|right)[_-]?/, '')
}

function classifyBone(boneName: string): AvatarRegion | null {
  const name = normalizeBoneName(boneName)
  // Feet and hands are checked before legs and spine because a foot/toe or hand/finger
  // bone must never be absorbed by the broader leg ("upleg" contains "leg") or arm regions.
  const order: AvatarRegion[] = ['feet', 'hands', 'head', 'legs', 'spine']
  for (const region of order) {
    if (LANDMARK_BONES[region].some(pattern => name.includes(pattern))) {
      return region
    }
  }
  return null
}

function accumulateRegionWeights(Three: ThreeModules, scene: Object3D): Record<AvatarRegion, number> {
  const weights: Record<AvatarRegion, number> = { head: 0, spine: 0, legs: 0, feet: 0, hands: 0 }

  scene.traverse((node: Object3D) => {
    if (!(node instanceof Three.SkinnedMesh) || !node.skeleton) {
      return
    }

    const bones = node.skeleton.bones
    const geometry = node.geometry as BufferGeometry
    const skinIndex = geometry.getAttribute('skinIndex')
    const skinWeight = geometry.getAttribute('skinWeight')
    if (!skinIndex || !skinWeight) {
      return
    }

    const boneRegions = bones.map(bone => classifyBone(bone.name))

    const getComponent = (attribute: typeof skinIndex, vertex: number, component: number): number =>
      component === 0
        ? attribute.getX(vertex)
        : component === 1
          ? attribute.getY(vertex)
          : component === 2
            ? attribute.getZ(vertex)
            : attribute.getW(vertex)

    const vertexCount = skinIndex.count
    const componentsPerVertex = Math.min(skinIndex.itemSize, 4)
    for (let v = 0; v < vertexCount; v++) {
      for (let c = 0; c < componentsPerVertex; c++) {
        const boneIdx = getComponent(skinIndex, v, c)
        const weight = getComponent(skinWeight, v, c)
        if (weight <= 0) {
          continue
        }
        const region = boneRegions[boneIdx]
        if (region) {
          weights[region] += weight
        }
      }
    }
  })

  return weights
}

export function suggestWearableCategory(Three: ThreeModules, scene: Object3D): WearableCategory | null {
  const weights = accumulateRegionWeights(Three, scene)

  const total = Object.values(weights).reduce((sum, w) => sum + w, 0)
  if (total <= 0) {
    return null
  }

  let bestRegion: AvatarRegion | null = null
  let bestWeight = 0
  for (const region of Object.keys(weights) as AvatarRegion[]) {
    if (weights[region] > bestWeight) {
      bestWeight = weights[region]
      bestRegion = region
    }
  }

  if (!bestRegion || bestWeight / total < DOMINANT_REGION_THRESHOLD) {
    return null
  }

  return REGION_TO_CATEGORY[bestRegion]
}
