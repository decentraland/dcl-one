interface Position {
  x: number
  y: number
  z: number
}

/** Projects the flat solver's metre offsets into a fixed world-space lane. */
export function createGaspMoverWorldLane(rightOffset = .90) {
  const origin: Position = { x: 0, y: 0, z: 0 }
  let anchored = false

  function reset(spawn: Readonly<Position>, cameraYaw: number, rootX = 0, rootZ = 0) {
    origin.x = spawn.x + Math.cos(cameraYaw) * rightOffset - rootX
    origin.y = spawn.y
    origin.z = spawn.z - Math.sin(cameraYaw) * rightOffset - rootZ
    anchored = true
  }

  function place(target: Position, rootX: number, rootZ: number) {
    if (!anchored) return false
    target.x = origin.x + rootX
    target.y = origin.y
    target.z = origin.z + rootZ
    return true
  }

  return { reset, place }
}
