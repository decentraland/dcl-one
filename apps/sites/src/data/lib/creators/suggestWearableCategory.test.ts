// @vitest-environment jsdom
import './test/setup'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { Scene, ThreeModules } from './three'
import { WearableCategory } from '@dcl/schemas'
import { suggestWearableCategory } from './suggestWearableCategory'

function createMockThree() {
  class MockMesh {
    material: any
    geometry: any
    name: string
    constructor(geometry?: any) {
      this.geometry = geometry
      this.name = ''
    }
  }
  class MockSkinnedMesh extends MockMesh {
    skeleton: any
  }
  class MockBone {
    name = ''
  }

  return {
    Mesh: MockMesh,
    SkinnedMesh: MockSkinnedMesh,
    Bone: MockBone
  }
}

type MockThree = ReturnType<typeof createMockThree>

function asThree(mock: Record<string, unknown>): ThreeModules {
  return mock as unknown as ThreeModules
}

function createScene(nodes: unknown[]): Scene {
  return {
    traverse: (callback: (node: unknown) => void) => {
      nodes.forEach(callback)
    }
  } as unknown as Scene
}

function createAttribute(values: number[][], itemSize: number) {
  return {
    count: values.length,
    itemSize,
    getX: (index: number) => values[index][0],
    getY: (index: number) => values[index][1],
    getZ: (index: number) => values[index][2],
    getW: (index: number) => values[index][3]
  }
}

function createSkinnedMesh(Three: MockThree, boneNames: string[], vertexBindings: number[][]) {
  const bones = boneNames.map(name => {
    const bone = new Three.Bone()
    bone.name = name
    return bone
  })

  const skinIndexValues: number[][] = []
  const skinWeightValues: number[][] = []
  for (const binding of vertexBindings) {
    const index = [0, 0, 0, 0]
    const weight = [0, 0, 0, 0]
    const perBone = 1 / binding.length
    binding.forEach((boneIdx, slot) => {
      index[slot] = boneIdx
      weight[slot] = perBone
    })
    skinIndexValues.push(index)
    skinWeightValues.push(weight)
  }

  const mesh = new Three.SkinnedMesh({
    getAttribute: (name: string) => {
      if (name === 'skinIndex') return createAttribute(skinIndexValues, 4)
      if (name === 'skinWeight') return createAttribute(skinWeightValues, 4)
      return null
    }
  })
  mesh.skeleton = { bones }
  return mesh
}

describe('suggestWearableCategory', () => {
  let Three: MockThree

  beforeEach(() => {
    Three = createMockThree()
  })

  afterEach(() => {
    vi.resetAllMocks()
  })

  describe('when the geometry is dominantly bound to the head bones', () => {
    let result: WearableCategory | null

    beforeEach(() => {
      const mesh = createSkinnedMesh(Three, ['Avatar_Head', 'Avatar_Neck'], [[0], [0], [1]])
      result = suggestWearableCategory(asThree(Three), createScene([mesh]))
    })

    it('should suggest the hat category', () => {
      expect(result).toBe(WearableCategory.HAT)
    })
  })

  describe('when the geometry is dominantly bound to the spine and arm bones', () => {
    let result: WearableCategory | null

    beforeEach(() => {
      const mesh = createSkinnedMesh(Three, ['Avatar_Spine', 'Avatar_LeftArm', 'Avatar_RightArm'], [[0], [1], [2], [0]])
      result = suggestWearableCategory(asThree(Three), createScene([mesh]))
    })

    it('should suggest the upper_body category', () => {
      expect(result).toBe(WearableCategory.UPPER_BODY)
    })
  })

  describe('when the geometry is dominantly bound to the leg bones', () => {
    let result: WearableCategory | null

    beforeEach(() => {
      const mesh = createSkinnedMesh(
        Three,
        ['Avatar_LeftUpLeg', 'Avatar_RightUpLeg', 'Avatar_LeftLeg'],
        [[0], [1], [2], [0]]
      )
      result = suggestWearableCategory(asThree(Three), createScene([mesh]))
    })

    it('should suggest the lower_body category', () => {
      expect(result).toBe(WearableCategory.LOWER_BODY)
    })
  })

  describe('when the geometry is dominantly bound to the foot bones', () => {
    let result: WearableCategory | null

    beforeEach(() => {
      const mesh = createSkinnedMesh(
        Three,
        ['Avatar_LeftFoot', 'Avatar_RightFoot', 'Avatar_LeftToeBase'],
        [[0], [1], [2], [0]]
      )
      result = suggestWearableCategory(asThree(Three), createScene([mesh]))
    })

    it('should suggest the feet category', () => {
      expect(result).toBe(WearableCategory.FEET)
    })
  })

  describe('when the geometry is dominantly bound to the hand bones', () => {
    let result: WearableCategory | null

    beforeEach(() => {
      const mesh = createSkinnedMesh(
        Three,
        ['Avatar_LeftHand', 'Avatar_RightHand', 'Avatar_LeftHandIndex'],
        [[0], [1], [2], [0]]
      )
      result = suggestWearableCategory(asThree(Three), createScene([mesh]))
    })

    it('should suggest the hands_wear category', () => {
      expect(result).toBe(WearableCategory.HANDS_WEAR)
    })
  })

  describe('when the geometry is dominantly bound to the forearm bones', () => {
    let result: WearableCategory | null

    beforeEach(() => {
      const mesh = createSkinnedMesh(Three, ['Avatar_LeftForeArm', 'Avatar_RightForeArm'], [[0], [1], [0], [1]])
      result = suggestWearableCategory(asThree(Three), createScene([mesh]))
    })

    it('should suggest the upper_body category', () => {
      expect(result).toBe(WearableCategory.UPPER_BODY)
    })
  })

  describe('when the geometry is split across two skinned meshes whose weights accumulate', () => {
    let result: WearableCategory | null

    beforeEach(() => {
      const spineMesh = createSkinnedMesh(Three, ['Avatar_Spine', 'Avatar_LeftArm'], [[0], [1], [0]])
      const armMesh = createSkinnedMesh(Three, ['Avatar_RightArm', 'Avatar_LeftFoot'], [[0], [0], [1]])
      result = suggestWearableCategory(asThree(Three), createScene([spineMesh, armMesh]))
    })

    it('should suggest the upper_body category', () => {
      expect(result).toBe(WearableCategory.UPPER_BODY)
    })
  })

  describe('when the geometry is spread evenly across multiple regions', () => {
    let result: WearableCategory | null

    beforeEach(() => {
      const mesh = createSkinnedMesh(
        Three,
        ['Avatar_Head', 'Avatar_Spine', 'Avatar_LeftUpLeg', 'Avatar_LeftFoot'],
        [[0], [1], [2], [3]]
      )
      result = suggestWearableCategory(asThree(Three), createScene([mesh]))
    })

    it('should return null', () => {
      expect(result).toBeNull()
    })
  })

  describe('when there are no skinned meshes in the scene', () => {
    let result: WearableCategory | null

    beforeEach(() => {
      const mesh = new Three.Mesh()
      result = suggestWearableCategory(asThree(Three), createScene([mesh]))
    })

    it('should return null', () => {
      expect(result).toBeNull()
    })
  })

  describe('when the skinned mesh has no skin attributes', () => {
    let result: WearableCategory | null

    beforeEach(() => {
      const mesh = new Three.SkinnedMesh({ getAttribute: () => null })
      mesh.skeleton = { bones: [] }
      result = suggestWearableCategory(asThree(Three), createScene([mesh]))
    })

    it('should return null', () => {
      expect(result).toBeNull()
    })
  })

  describe('when none of the bound bones match a known avatar region', () => {
    let result: WearableCategory | null

    beforeEach(() => {
      const mesh = createSkinnedMesh(Three, ['Prop_Root', 'Some_Other_Bone'], [[0], [1]])
      result = suggestWearableCategory(asThree(Three), createScene([mesh]))
    })

    it('should return null', () => {
      expect(result).toBeNull()
    })
  })
})
