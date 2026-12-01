interface Quaternion {
  x: number
  y: number
  z: number
  w: number
}

interface Vector3 {
  x: number
  y: number
  z: number
}

export interface GaspAvatarPose {
  rotations: readonly {bone: number, rotation: Readonly<Quaternion>}[]
  hipsOffset?: Readonly<Vector3>
}

function createGaspAvatarPoseEncoder() {
  const boneLength = 26
  const header = 3
  const bytes = new Uint8Array(header + 22 * boneLength + 17)
  const view = new DataView(bytes.buffer)
  let cursor = 0

  function writeFloat(field: number, value: number) {
    bytes[cursor++] = (field << 3) | 5
    view.setFloat32(cursor, value, true)
    cursor += 4
  }

  return ({rotations, hipsOffset}: GaspAvatarPose) => {
    if (rotations.length > 22) throw new RangeError('GASP avatar pose exceeds the canonical skeleton')
    const length = rotations.length * boneLength + (hipsOffset ? 17 : 0)
    cursor = 0
    bytes[cursor++] = (8 << 3) | 2
    if (length >= 128) bytes[cursor++] = (length & 127) | 128
    bytes[cursor++] = length >= 128 ? length >> 7 : length
    let seen = 0
    for (const {bone, rotation: {x,y,z,w}} of rotations) {
      const norm = x*x + y*y + z*z + w*w
      if (!Number.isInteger(bone) || bone < 1 || bone > 22 || (seen & (1 << bone)) ||
          !Number.isFinite(norm) || norm < .98 || norm > 1.02) {
        throw new RangeError('Invalid GASP avatar quaternion or canonical bone')
      }
      seen |= 1 << bone
      bytes[cursor++] = 10
      bytes[cursor++] = boneLength - 2
      bytes[cursor++] = 8
      bytes[cursor++] = bone
      bytes[cursor++] = 18
      bytes[cursor++] = 20
      writeFloat(1,x)
      writeFloat(2,y)
      writeFloat(3,z)
      writeFloat(4,w)
    }
    if (hipsOffset) {
      const {x,y,z} = hipsOffset
      if (!(Math.hypot(x,y,z) <= 60)) throw new RangeError('Invalid GASP hips offset')
      bytes[cursor++] = 18
      bytes[cursor++] = 15
      writeFloat(1,x)
      writeFloat(2,y)
      writeFloat(3,z)
    }
    return bytes.subarray(0,cursor)
  }
}

type MovementSchema<Movement, Builder extends {writeBuffer(buffer: Uint8Array, writeLength: boolean): unknown}> = {
  serialize(value: Movement, builder: Builder): unknown
}
const installedSchemas = new WeakSet<object>()

/** Adds AvatarMovement.local_pose to this portable while it uses the standard SDK. */
export function installGaspAvatarPose<Movement, Builder extends {writeBuffer(buffer: Uint8Array, writeLength: boolean): unknown}>(
  schema: MovementSchema<Movement, Builder>,
) {
  if (installedSchemas.has(schema)) return
  const encode = createGaspAvatarPoseEncoder()
  const original = schema.serialize.bind(schema)
  schema.serialize = (value,builder) => {
    original(value,builder)
    const pose = (value as Movement & {localPose?: GaspAvatarPose}).localPose
    if (pose) builder.writeBuffer(encode(pose),false)
  }
  installedSchemas.add(schema)
}
