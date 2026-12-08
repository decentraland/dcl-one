// The mesh of a binary FBX file (version 7.x): what tools/textures.ts needs of the reference client's dust lump.
import { inflateSync } from 'node:zlib'

// The mesh's vertices, and its triangles: each three vertex indices and the normal of each of its corners.
export type Mesh = {
  vertices: [number, number, number][]
  triangles: { corners: [number, number, number]; normals: [number, number, number][] }[]
}

type Node = { name: string; props: unknown[]; children: Node[] }

// The file's top-level nodes. A node record is its end offset, property count and property list length (64-bit from
// version 7.5, 32-bit before), its name, its properties, then its children up to its end offset.
function nodes(file: Buffer): Node[] {
  if (file.toString('latin1', 0, 20) !== 'Kaydara FBX Binary  ') throw new Error('not a binary FBX file')
  const wide = file.readUInt32LE(23) >= 7500
  const property = (at: number): [unknown, number] => {
    const type = String.fromCharCode(file[at++])
    switch (type) {
      case 'Y': return [file.readInt16LE(at), at + 2]
      case 'C': return [file[at] !== 0, at + 1]
      case 'I': return [file.readInt32LE(at), at + 4]
      case 'F': return [file.readFloatLE(at), at + 4]
      case 'D': return [file.readDoubleLE(at), at + 8]
      case 'L': return [Number(file.readBigInt64LE(at)), at + 8]
      case 'S': case 'R': {
        const length = file.readUInt32LE(at)
        return [file.toString('latin1', at + 4, at + 4 + length), at + 4 + length]
      }
      case 'f': case 'd': case 'l': case 'i': case 'b': {
        const count = file.readUInt32LE(at), encoding = file.readUInt32LE(at + 4), length = file.readUInt32LE(at + 8)
        let data = file.subarray(at + 12, at + 12 + length)
        if (encoding === 1) data = inflateSync(data)
        const size = { f: 4, d: 8, l: 8, i: 4, b: 1 }[type]
        const read = (i: number) => type === 'f' ? data.readFloatLE(i * size) : type === 'd' ? data.readDoubleLE(i * size)
          : type === 'l' ? Number(data.readBigInt64LE(i * size)) : type === 'i' ? data.readInt32LE(i * size) : data[i]
        return [Array.from({ length: count }, (_, i) => read(i)), at + 12 + length]
      }
      default: throw new Error(`unknown FBX property type ${type}`)
    }
  }
  const node = (at: number): [Node | undefined, number] => {
    const end = wide ? Number(file.readBigUInt64LE(at)) : file.readUInt32LE(at)
    const count = wide ? Number(file.readBigUInt64LE(at + 8)) : file.readUInt32LE(at + 4)
    at += wide ? 24 : 12
    const name = file.toString('latin1', at + 1, at + 1 + file[at])
    at += 1 + file[at]
    if (end === 0) return [undefined, at]
    const props: unknown[] = []
    for (let i = 0; i < count; i++) {
      const [value, next] = property(at)
      props.push(value)
      at = next
    }
    const children: Node[] = []
    while (at < end) {
      const [child, next] = node(at)
      at = next
      if (child === undefined) break
      children.push(child)
    }
    return [{ name, props, children }, end]
  }
  const top: Node[] = []
  for (let at = 27; ;) {
    const [next, after] = node(at)
    if (next === undefined) return top
    top.push(next)
    at = after
  }
}

function find(node: Node, name: string): Node | undefined {
  if (node.name === name) return node
  for (const child of node.children) {
    const found = find(child, name)
    if (found !== undefined) return found
  }
  return undefined
}

const array = (node: Node | undefined, name: string): number[] => {
  const found = node && find(node, name)
  if (found === undefined) throw new Error(`no ${name} in the FBX mesh`)
  return found.props[0] as number[]
}

// The first mesh of the file, as its file stores it: the geometry's own coordinates, without its model's transform,
// as a mesh importer that bakes no axis conversion keeps it. Its polygons are fanned into triangles. Its normals are
// per polygon corner, directly or through an index.
export function readMesh(file: Buffer): Mesh {
  const geometry = nodes(file).map((n) => find(n, 'Geometry')).find((g) => g !== undefined)
  const flat = array(geometry, 'Vertices')
  const polygons = array(geometry, 'PolygonVertexIndex')
  const normalLayer = geometry && find(geometry, 'LayerElementNormal')
  const normals = array(normalLayer, 'Normals')
  const mapping = normalLayer && find(normalLayer, 'MappingInformationType')?.props[0]
  if (mapping !== 'ByPolygonVertex') throw new Error(`FBX normals mapped ${String(mapping)}, not by polygon corner`)
  const direct = find(normalLayer!, 'ReferenceInformationType')?.props[0] === 'Direct'
  const normalIndex = direct ? polygons.map((_, i) => i) : array(normalLayer, 'NormalsIndex')
  const vertices = Array.from({ length: flat.length / 3 }, (_, i) => [flat[3 * i], flat[3 * i + 1], flat[3 * i + 2]] as [number, number, number])
  const normal = (i: number): [number, number, number] => [normals[3 * i], normals[3 * i + 1], normals[3 * i + 2]]
  const triangles: Mesh['triangles'] = []
  let polygon: number[] = []
  polygons.forEach((index, corner) => {
    // the last corner of a polygon has its index's bits flipped
    polygon.push(corner)
    if (index >= 0) return
    const vertex = (c: number) => (polygons[c] < 0 ? ~polygons[c] : polygons[c])
    for (let i = 1; i + 1 < polygon.length; i++) {
      const cs = [polygon[0], polygon[i], polygon[i + 1]]
      triangles.push({
        corners: cs.map(vertex) as [number, number, number],
        normals: cs.map((c) => normal(normalIndex[c])),
      })
    }
    polygon = []
  })
  return { vertices, triangles }
}
