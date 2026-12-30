import type { FaceUv, Solid, SolidFace, Vec3 } from './solid';
import { cornersOf, cross, dot, faceNormal, normalize } from './solid';

/** What a face looks like: a colour, and a texture that the colour then tints. */
export type BlockMaterial = {
  /** `#rrggbb`. */
  color: string;
  roughness: number;
  /** File name of a texture beside the model. */
  texture?: string;
};

export const plainMaterial = (color: string, texture?: string): BlockMaterial => ({
  color: color.toLowerCase(),
  roughness: 0.9,
  ...(texture ? { texture } : {}),
});

/** One name per look, so blocks and faces that look the same share a material. */
export const materialName = ({ color, texture }: BlockMaterial) =>
  texture ? `${color} ${texture}` : color;

export const DEFAULT_COLOR = '#c4c4c4';
export const isColor = (value: unknown): value is string =>
  typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);

/** Linear RGBA, as glTF and the viewports take colours. */
export function linear(color: string): [number, number, number, number] {
  const channel = (at: number) => {
    const c = parseInt(color.slice(at, at + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return [channel(1), channel(3), channel(5), 1];
}

export const DEFAULT_UV: FaceUv = { scale: [2, 2], offset: [0, 0], rotation: 0 };

/** The face's look with an image of `size` metres in place of one of `before`, unless resized. */
export const resizedUv = (uv: FaceUv = DEFAULT_UV, before: number, size: number): FaceUv =>
  uv.scale.every(n => n === before) ? { ...uv, scale: [size, size] } : uv;

/** Rightwards and upwards as someone facing the face from outside sees it. */
export function faceAxes(normal: Vec3): [Vec3, Vec3] {
  const up: Vec3 = Math.abs(normal[1]) > 0.999 ? [0, 0, 1] : [0, 1, 0];
  const right = normalize(cross(normal, up));
  return [right, cross(right, normal)];
}

/** Metres from the texture's origin, across and up, turned but not yet scaled. */
function onTexture(uv: FaceUv, [right, up]: [Vec3, Vec3], v: Vec3): [number, number] {
  const [a, b] = [dot(v, right), dot(v, up)];
  const angle = (uv.rotation * Math.PI) / 180;
  const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
  return [a * cos + b * sin, b * cos - a * sin];
}

/** Texture coordinates of the face's corners; images run downwards in glTF. */
export function faceUvs(solid: Solid, face: SolidFace): Array<[number, number]> {
  const uv = face.uv ?? DEFAULT_UV;
  const axes = uv.axes ?? faceAxes(faceNormal(solid, face));
  return cornersOf(face).map(v => {
    const [a, b] = onTexture(uv, axes, solid.vertices[v]);
    return [(a + uv.offset[0]) / uv.scale[0], -(b + uv.offset[1]) / uv.scale[1]];
  });
}

/** Below this cosine between them, a face is edge-on to its texture. */
const EDGE_ON = 0.05;

/**
 * The face's texture sized and placed to cover it exactly once. A piece of a bent face can stand
 * edge-on to the texture it was given; it then gets the texture straight on.
 */
export function fitUv(solid: Solid, face: SolidFace): FaceUv {
  const { axes: held, ...rest } = face.uv ?? DEFAULT_UV;
  const normal = faceNormal(solid, face);
  const keeps = held && Math.abs(dot(normalize(cross(...held)), normal)) > EDGE_ON;
  const uv: FaceUv = keeps ? { ...rest, axes: held } : rest;
  const axes = uv.axes ?? faceAxes(normal);
  const points = face.loop.map(v => onTexture(uv, axes, solid.vertices[v]));
  const [min, max] = [Math.min, Math.max].map(of => [0, 1].map(k => of(...points.map(p => p[k]))));
  return {
    ...uv,
    scale: [max[0] - min[0], max[1] - min[1]],
    offset: [0 - min[0], 0 - min[1]],
  };
}

/**
 * The same look after the face's points moved to other coordinates, where `back` takes a new
 * point to its old one (any affine move).
 */
export function movedUv(uv: FaceUv, normal: Vec3, back: (v: Vec3) => Vec3): FaceUv {
  const axes = uv.axes ?? faceAxes(normal);
  const origin = back([0, 0, 0]);
  const units: Vec3[] = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ];
  const columns = units.map(e => back(e).map((n, i) => n - origin[i]) as Vec3);
  const [a, b] = onTexture(uv, axes, origin);
  return {
    ...uv,
    axes: axes.map(axis => columns.map(c => dot(c, axis)) as Vec3) as [Vec3, Vec3],
    offset: [uv.offset[0] + a, uv.offset[1] + b],
  };
}
