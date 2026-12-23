import type { Manifold, ManifoldToplevel } from 'manifold-3d';

import type { Shape } from './block';
import { polygonsFromTriangles } from './polygons';
import type { Solid, SolidFace, SolidProblem, Vec3 } from './solid';
import { round, solidProblem, tidy, triangulate } from './solid';

/** Take `tools` out of `shapes`, make all one shape, or keep only what both cover. */
export type CombineKind = 'subtract' | 'union' | 'intersect';

export type CombineRequest = { kind: CombineKind; shapes: Shape[]; tools: Shape[] };

/** `apart`: the blocks don't overlap, so nothing would change. */
export type Combined = { shapes: Shape[] } | { problem: SolidProblem | 'apart' };

const volumeOf = (m: Manifold) => m.volume();

/**
 * Combine shapes with Manifold. Each triangle that comes back names the face it was cut from,
 * so the result is faces again, each with its source's material and texture placement.
 */
export function combineShapes(
  { Manifold, Mesh64 }: ManifoldToplevel,
  { kind, shapes, tools }: CombineRequest,
): Combined {
  /** Everything made here lives outside JavaScript's memory and is freed by hand. */
  const made: Manifold[] = [];
  const keep = (m: Manifold) => {
    made.push(m);
    return m;
  };
  const sources: SolidFace[] = [];

  const toManifold = (solid: Solid) => {
    const triVerts: number[] = [];
    const faceID: number[] = [];
    for (const face of solid.faces) {
      const id = sources.push(face) - 1;
      const triangles = triangulate(solid.vertices, face);
      triVerts.push(...triangles);
      for (let t = 0; t < triangles.length; t += 3) faceID.push(id);
    }
    return keep(
      new Manifold(
        new Mesh64({
          numProp: 3,
          vertProperties: Float64Array.from(solid.vertices.flat()),
          triVerts: Uint32Array.from(triVerts),
          faceID: Uint32Array.from(faceID),
        }),
      ),
    );
  };

  const toSolid = (m: Manifold): Solid => {
    const mesh = m.getMesh64();
    const { numProp, vertProperties, triVerts, faceID } = mesh;
    const merged = new Map<number, number>();
    mesh.mergeFromVert.forEach((v, i) => merged.set(v, mesh.mergeToVert[i]));
    const vertices: Vec3[] = [];
    for (let v = 0; v * numProp < vertProperties.length; v++) {
      const at = v * numProp;
      vertices.push(round([vertProperties[at], vertProperties[at + 1], vertProperties[at + 2]]));
    }
    const triangles = Array.from(faceID, (key, t) => ({
      key,
      corners: [0, 1, 2].map(k => {
        const v = triVerts[t * 3 + k];
        return merged.get(v) ?? v;
      }) as [number, number, number],
    }));
    const faces = polygonsFromTriangles(vertices, triangles).map(({ key, loop, holes }, i) => {
      const { id: _, loop: __, holes: ___, ...look } = sources[key];
      return { ...look, id: i + 1, loop, ...(holes ? { holes } : {}) };
    });
    return tidy({ vertices, faces, nextFaceId: faces.length + 1 });
  };

  try {
    const tool = keep(Manifold.union(tools.map(s => toManifold(s.solid))));
    const own = shapes.map(shape => ({ shape, from: toManifold(shape.solid) }));
    const out: Shape[] = [];
    let changed = false;
    const add = (m: Manifold) => {
      for (const part of m.decompose()) {
        keep(part);
        if (volumeOf(part) > 1e-6) out.push({ solid: toSolid(part) });
      }
    };
    if (kind === 'union') {
      add(keep(Manifold.union([...own.map(o => o.from), tool])));
      changed = out.length < shapes.length + tools.length;
    }
    for (const { shape, from } of kind === 'union' ? [] : own) {
      const both = keep(from.intersect(tool));
      if (volumeOf(both) <= 1e-6) {
        if (kind === 'subtract') out.push(shape);
        else changed = true;
        continue;
      }
      changed = true;
      add(kind === 'subtract' ? keep(from.subtract(tool)) : both);
    }
    if (!changed) return { problem: 'apart' };
    if (out.length === 0) return { problem: kind === 'intersect' ? 'apart' : 'empty' };
    for (const { solid } of out) {
      const problem = solidProblem(solid);
      if (problem) return { problem };
    }
    return { shapes: out };
  } finally {
    for (const m of made) m.delete();
  }
}
