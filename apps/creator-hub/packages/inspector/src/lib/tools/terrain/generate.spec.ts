import { deflateSync, inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';

import { TerrainField, LEGACY_CELL_SIZE } from './field';
import { fbm, valueNoise } from './noise';
import { generate, heightPicture, paintFromImage } from './generate';
import { CELL_HAND, CELL_LOCK } from './field';
import { setHeights } from './brush';
import { decodePngGrey } from './heightmap';
import {
  OPEN_WATER_DEPTH,
  bakeWater,
  floodRegion,
  keepWet,
  levelFromSpill,
  openWaterLevel,
  spillLevel,
  spillMap,
  vertexAt,
  waterBorder,
  waterMesh,
  waterOutline,
  WATER_DEPTH_COLOURS,
  coveredWater,
} from './water';
import type { WaterBody } from './codec';

const one = { base: { x: 0, y: 0 }, parcels: [{ x: 0, y: 0 }] };
const field = () => new TerrainField(one, undefined, LEGACY_CELL_SIZE);

/** A PNG of the given colour type and depth from raw samples, each row with filter `filter`. */
function png(width: number, height: number, type: number, depth: 8 | 16, samples: number[]) {
  const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[type]!;
  const bpp = (channels * depth) / 8;
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const bytes = new Uint8Array(height * stride);
  samples.forEach((s, i) => {
    if (depth === 16) {
      bytes[i * 2] = s >> 8;
      bytes[i * 2 + 1] = s & 0xff;
    } else bytes[i] = s;
  });
  for (let y = 0; y < height; y++) {
    // Filter 1 (Sub) on odd rows, to exercise the unfiltering.
    const filter = y % 2;
    raw[y * (stride + 1)] = filter;
    for (let i = 0; i < stride; i++) {
      const x = bytes[y * stride + i];
      const left = filter === 1 && i >= bpp ? bytes[y * stride + i - bpp] : 0;
      raw[y * (stride + 1) + 1 + i] = (x - left) & 0xff;
    }
  }
  const chunk = (name: string, body: Uint8Array) => {
    const out = new Uint8Array(12 + body.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, body.length);
    out.set(
      [...name].map(c => c.charCodeAt(0)),
      4,
    );
    out.set(body, 8);
    return out;
  };
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  ihdr.set([depth, type, 0, 0, 0], 8);
  const parts = [
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', new Uint8Array(deflateSync(raw))),
    chunk('IEND', new Uint8Array()),
  ];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

describe('noise', () => {
  it('is deterministic, in 0..1 and continuous', () => {
    for (let i = 0; i < 200; i++) {
      const x = i * 0.37;
      const y = i * 0.11;
      const v = fbm(x, y, 7, 3, 4);
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(1);
      expect(fbm(x, y, 7, 3, 4)).toBe(v);
      expect(Math.abs(valueNoise(x + 1e-4, y, 3) - valueNoise(x, y, 3))).toBeLessThan(0.01);
    }
  });

  it('changes with the seed', () => {
    expect(fbm(1.3, 2.7, 1, 2, 3)).not.toBe(fbm(1.3, 2.7, 2, 2, 3));
  });
});

describe('generate', () => {
  it('spans hills from the base to base + height', () => {
    const f = field();
    const { heights } = generate(f, {
      kind: 'hills',
      height: 6,
      size: 8,
      roughness: 0.5,
      seed: 4,
      base: 1,
    });
    expect(Math.min(...heights)).toBeCloseTo(1, 4);
    expect(Math.max(...heights)).toBeCloseTo(7, 4);
  });

  it('maps black to the lowest height and white to the highest, the top row to the north', () => {
    const f = field();
    // Two rows: white on top (north), black below (south).
    const image = { width: 2, height: 2, data: new Float32Array([1, 1, 0, 0]) };
    const { heights } = generate(f, {
      kind: 'heightmap',
      image,
      low: 2,
      high: 10,
      fit: 'stretch',
      smooth: 0,
    });
    expect(heights[f.index(0, 0)]).toBeCloseTo(2);
    expect(heights[f.index(0, f.rows - 1)]).toBeCloseTo(10);
    expect(heights[f.index(5, Math.floor(f.rows / 2))]).toBeCloseTo(6, 0);
  });

  it('smooths a step when asked', () => {
    const f = field();
    const image = { width: 2, height: 1, data: new Float32Array([0, 1]) };
    const step = (smooth: number) =>
      generate(f, { kind: 'heightmap', image, low: 0, high: 8, fit: 'stretch', smooth }).heights;
    const row = 10;
    const slope = (h: Float32Array) =>
      Math.max(
        ...Array.from({ length: f.columns - 1 }, (_, c) =>
          Math.abs(h[f.index(c + 1, row)] - h[f.index(c, row)]),
        ),
      );
    expect(slope(step(3))).toBeLessThanOrEqual(slope(step(0)) + 1e-6);
  });

  it('paints presets with the starter layers and keeps the ground at or above 0', () => {
    const f = field();
    for (const preset of ['rolling', 'valley', 'island'] as const) {
      const { heights, paint } = generate(f, { kind: 'preset', preset, seed: 1 });
      expect(Math.min(...heights)).toBeGreaterThanOrEqual(0);
      expect(Math.max(...heights)).toBeLessThanOrEqual(f.maxHeight);
      expect(paint).toBeDefined();
      expect(Math.max(...paint!)).toBeLessThan(4);
    }
    expect(generate(f, { kind: 'preset', preset: 'flat', seed: 1 }).paint).toBeUndefined();
  });
});

describe('the island preset', () => {
  const island = (f: TerrainField) => {
    const { heights, sea } = generate(f, { kind: 'preset', preset: 'island', seed: 7 });
    f.heights.set(heights);
    return sea!;
  };

  it('stands above its sea, with sand under the sea and at the shore', () => {
    const f = field();
    const { heights, paint, sea } = generate(f, { kind: 'preset', preset: 'island', seed: 7 });
    expect(sea).toBeGreaterThan(0);
    expect(heights[f.index(f.columns >> 1, f.rows >> 1)]).toBeGreaterThan(sea! + 1);
    for (let row = 0; row < f.cellRows; row++) {
      for (let col = 0; col < f.cellColumns; col++) {
        if (heights[f.index(col, row)] < sea! - 0.2) expect(paint![f.cellIndex(col, row)]).toBe(3);
      }
    }
    expect(generate(f, { kind: 'preset', preset: 'valley', seed: 7 }).sea).toBeUndefined();
  });

  it('lays its sea bed shallow by the shore and deeper towards the edge, never under 0 m', () => {
    const f = field();
    const sea = island(f);
    // Along the line from the middle to the east edge, past the beach.
    const depth = (x: number) => sea - f.sample(x, 8);
    expect(depth(13)).toBeGreaterThan(0);
    expect(depth(13)).toBeLessThan(0.6);
    expect(depth(15.5)).toBeGreaterThan(depth(13) + 0.6);
    expect(Math.min(...f.heights)).toBeGreaterThanOrEqual(0);
  });

  it('grows its hill with the scene, so a wide island is not flat', () => {
    const small = field();
    const big = new TerrainField(
      {
        base: { x: 0, y: 0 },
        parcels: [0, 1, 2].flatMap(x => [0, 1, 2].map(y => ({ x, y }))),
      },
      undefined,
      LEGACY_CELL_SIZE,
    );
    island(small);
    island(big);
    const top = (f: TerrainField) => Math.max(...f.heights);
    expect(top(big)).toBeGreaterThan(top(small) * 2.5);
    expect(top(big)).toBeLessThanOrEqual(big.maxHeight / 2 + 0.3);
  });
});

describe('heightmap', () => {
  it('reads an 8-bit grey PNG', async () => {
    const image = await decodePngGrey(png(3, 2, 0, 8, [0, 128, 255, 255, 64, 0]));
    expect(image.width).toBe(3);
    expect(image.height).toBe(2);
    expect(Array.from(image.data).map(v => Math.round(v * 255))).toEqual([0, 128, 255, 255, 64, 0]);
  });

  it('keeps every step of a 16-bit grey PNG', async () => {
    const image = await decodePngGrey(png(2, 2, 0, 16, [0, 1, 65534, 65535]));
    expect(image.data[1]).toBeCloseTo(1 / 65535, 8);
    expect(image.data[2]).toBeCloseTo(65534 / 65535, 8);
  });

  it('averages RGBA to grey', async () => {
    const image = await decodePngGrey(
      png(2, 2, 6, 8, [30, 60, 90, 255, 0, 0, 0, 0, 255, 255, 255, 9, 3, 3, 3, 3]),
    );
    expect(image.data[0] * 255).toBeCloseTo(60);
    expect(image.data[2]).toBeCloseTo(1);
  });

  it('refuses what is not a PNG', async () => {
    await expect(decodePngGrey(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]))).rejects.toThrow('PNG');
  });
});

describe('water', () => {
  /** A 16 m parcel with a 1 m deep bowl in its middle, its rim 1 m above the ground around. */
  function bowl() {
    const f = field();
    f.heights.fill(1);
    for (let row = 0; row < f.rows; row++) {
      for (let col = 0; col < f.columns; col++) {
        const d = Math.hypot(f.xOf(col) - 8, f.zOf(row) - 8);
        if (d < 4) f.heights[f.index(col, row)] = 0;
        else if (d < 5) f.heights[f.index(col, row)] = 2;
      }
    }
    return f;
  }

  it('finds the level a hollow holds before it spills', () => {
    const level = spillLevel(bowl(), 8, 8);
    expect(level).toBeCloseTo(2 - 0.05);
  });

  it('holds nothing on open ground', () => {
    const f = field();
    expect(spillLevel(f, 8, 8)).toBeNull();
  });

  it('works out the spill level of every point at once, as for one point', () => {
    const f = bowl();
    f.heights[f.index(3, 3)] = 0.2;
    const map = spillMap(f);
    for (const [x, z] of [
      [8, 8],
      [9.5, 7],
      [1.5, 1.5],
      [12, 3],
      [0.5, 15],
    ]) {
      const one = spillLevel(f, x, z);
      const all = levelFromSpill(f, map, vertexAt(f, x, z));
      if (one === null) expect(all).toBeNull();
      else expect(all).toBeCloseTo(one);
    }
  });

  it('floods open ground a little over the clicked point, up to the border', () => {
    const f = field();
    // A hill in the middle stays dry.
    f.heights[f.index(16, 16)] = 3;
    const level = openWaterLevel(f, vertexAt(f, 2, 2))!;
    expect(level).toBeCloseTo(OPEN_WATER_DEPTH);
    const body: WaterBody = { id: 'sea', x: 2, z: 2, level, style: 'lake' };
    const region = floodRegion(f, body);
    expect(region[f.index(16, 16)]).toBe(0);
    expect(region.filter(wet => wet === 0)).toHaveLength(1);
    const mesh = waterMesh(f, body)!;
    const xs = [...mesh.positions].filter((_, i) => i % 3 === 0).map(x => x + mesh.origin.x);
    expect(Math.min(...xs)).toBeCloseTo(f.xOf(0));
    expect(Math.max(...xs)).toBeCloseTo(f.xOf(f.columns - 1));
  });

  it('puts no open water where the height limit leaves no room, or off the scene', () => {
    const f = new TerrainField({
      base: { x: 0, y: 0 },
      parcels: [
        { x: 0, y: 0 },
        { x: 1, y: 0 },
        { x: 0, y: 1 },
      ],
    });
    expect(openWaterLevel(f, vertexAt(f, 24, 24))).toBeNull();
    f.heights.fill(f.maxHeight);
    expect(openWaterLevel(f, vertexAt(f, 8, 8))).toBeNull();
  });

  it('moves the point of a body only when the ground rises over it, and within its water', () => {
    const f = field();
    const level = 0.5;
    const spot = { x: 8, z: 8, level };
    const before = f.clone();
    f.heights[vertexAt(f, 2, 2)] = 3;
    expect(keepWet(f, spot, before)).toBe(spot);
    f.heights[vertexAt(f, 8, 8)] = 3;
    const moved = keepWet(f, spot, before);
    expect(floodRegion(f, spot).some(wet => wet === 1)).toBe(false);
    expect(floodRegion(f, moved).filter(wet => wet === 0)).toHaveLength(2);
    // Again, where it went.
    const between = f.clone();
    f.heights[vertexAt(f, moved.x, moved.z)] = 3;
    const again = keepWet(f, moved, between);
    expect(floodRegion(f, again).filter(wet => wet === 0)).toHaveLength(3);
  });

  it('leaves the point of a filled-in pond, rather than flood the ground around it', () => {
    // A pond at 2 m on a plateau; the scene around the plateau lies lower than the pond.
    const f = field();
    f.heights.fill(0);
    for (let row = 8; row <= 24; row++) {
      for (let col = 8; col <= 24; col++) f.heights[f.index(col, row)] = 3;
    }
    f.heights[f.index(16, 16)] = 1;
    const pond = { x: f.xOf(16), z: f.zOf(16), level: 2 };
    const before = f.clone();
    f.heights[f.index(16, 16)] = 3;
    expect(keepWet(f, pond, before)).toBe(pond);
  });

  it('draws the border of an L-shaped scene where the water meets it', () => {
    const f = new TerrainField({
      base: { x: 0, y: 0 },
      parcels: [
        { x: 0, y: 0 },
        { x: 1, y: 0 },
        { x: 0, y: 1 },
      ],
    });
    const region = floodRegion(f, { x: 8, z: 8, level: 0.5 });
    const length = (lines: { x: number; z: number }[][]) =>
      lines.reduce((sum, [a, b]) => sum + Math.hypot(b.x - a.x, b.z - a.z), 0);
    // Eight outer sides of 16 m.
    expect(length(waterBorder(f, region))).toBeCloseTo(8 * 16);
    // A dry stretch of the border is left out.
    region.fill(0, 0, f.index(5, 0));
    expect(length(waterBorder(f, region))).toBeLessThan(8 * 16);
  });

  it('outlines the shore where the side of the bowl rises through the level', () => {
    const f = bowl();
    const level = 1.5;
    const lines = waterOutline(f, floodRegion(f, { x: 8, z: 8, level }), level);
    expect(lines).toHaveLength(1);
    const loop = lines[0];
    expect(loop[0]).toEqual(loop[loop.length - 1]);
    for (const p of loop) {
      // Between the bowl's floor (radius 4) and its rim (radius 5).
      const d = Math.hypot(p.x - 8, p.z - 8);
      expect(d).toBeGreaterThanOrEqual(3.9);
      expect(d).toBeLessThanOrEqual(5.1);
    }
  });

  it('keeps two ponds that only touch at a corner apart', () => {
    const f = field();
    f.heights.fill(1);
    f.heights[f.index(10, 10)] = 0;
    f.heights[f.index(11, 11)] = 0;
    const region = new Uint8Array(f.heights.length);
    region[f.index(10, 10)] = 1;
    region[f.index(11, 11)] = 1;
    expect(waterOutline(f, region, 0.5)).toHaveLength(2);
  });

  it('floods only the connected ground below the level', () => {
    const f = bowl();
    // A second hollow outside the rim, which the flood must not reach.
    f.heights[f.index(1, 1)] = 0;
    const body: WaterBody = { id: 'a', x: 8, z: 8, level: 1.5, style: 'lake' };
    const region = floodRegion(f, body);
    expect(region[f.index(1, 1)]).toBe(0);
    expect(region[f.index(16, 16)]).toBe(1);
    let count = 0;
    for (let i = 0; i < region.length; i++) {
      if (region[i]) {
        count++;
        expect(f.heights[i]).toBeLessThan(1.5);
      }
    }
    expect(count).toBeGreaterThan(150);
  });

  it('keeps the water on the parcels the scene owns', () => {
    // An L of three parcels: (1,1) is not the scene's, though the bounding box holds it.
    const f = new TerrainField({
      base: { x: 0, y: 0 },
      parcels: [
        { x: 0, y: 0 },
        { x: 1, y: 0 },
        { x: 0, y: 1 },
      ],
    });
    f.heights.fill(0);
    const body: WaterBody = { id: 'a', x: 8, z: 8, level: 1, style: 'lake' };
    const region = floodRegion(f, body);
    const middle = f.index(f.columns - 3, f.rows - 3);
    expect(region[middle]).toBe(0);
    const mesh = waterMesh(f, body)!;
    let corners = 0;
    for (let i = 0; i < mesh.positions.length; i += 3) {
      const x = mesh.positions[i] + mesh.origin.x;
      const z = mesh.positions[i + 2] + mesh.origin.z;
      expect(x > 16.01 && z > 16.01).toBe(false);
      corners++;
    }
    expect(corners).toBeGreaterThan(0);
  });

  it('covers the flooded cells with few flat rectangles at the level', () => {
    const f = bowl();
    const body: WaterBody = { id: 'a', x: 8, z: 8, level: 1.5, style: 'tropical' };
    const mesh = waterMesh(f, body)!;
    expect(mesh.origin.x).toBeCloseTo(8);
    expect(mesh.origin.z).toBeCloseTo(8);
    expect(mesh.origin.y).toBeGreaterThan(1.5);
    for (let i = 1; i < mesh.positions.length; i += 3) expect(mesh.positions[i]).toBe(0);
    // Far fewer than one quad per cell (~200 wet cells).
    expect(mesh.triangles).toBeLessThan(60);
  });

  it('bakes nothing for a point above the level, and a named GLB otherwise', () => {
    const f = bowl();
    expect(bakeWater(f, { id: 'a', x: 1, z: 1, level: 0.5, style: 'lake' })).toBeNull();
    const baked = bakeWater(f, { id: 'pond', x: 8, z: 8, level: 1.5, style: 'swamp' })!;
    expect(baked.path).toMatch(/water-pond\.[0-9a-f]+\.glb$/);
    expect(new TextDecoder().decode(baked.bytes.subarray(0, 4))).toBe('glTF');
  });

  it('moves the ripples with a loop in the model itself, one copy showing at a time', () => {
    const baked = bakeWater(bowl(), { id: 'pond', x: 8, z: 8, level: 1.5, style: 'lake' })!;
    const dv = new DataView(baked.bytes.buffer, baked.bytes.byteOffset);
    const json = JSON.parse(
      new TextDecoder().decode(baked.bytes.subarray(20, 20 + dv.getUint32(12, true))),
    );
    const ripples = json.nodes.filter((n: { name: string }) => n.name.startsWith('ripples_'));
    expect(json.nodes[0].name).toBe('water');
    expect(ripples.length).toBeGreaterThan(1);
    const [clip] = json.animations;
    const scales = clip.channels.filter((c: any) => c.target.path === 'scale');
    expect(scales).toHaveLength(ripples.length);
    for (const channel of scales) {
      expect(clip.samplers[channel.sampler].interpolation).toBe('STEP');
    }
    const floats = (index: number) => {
      const accessor = json.accessors[index];
      const view = json.bufferViews[accessor.bufferView];
      const size = { SCALAR: 1, VEC2: 2, VEC3: 3 }[accessor.type as 'SCALAR'];
      const start = baked.bytes.byteOffset + 20 + dv.getUint32(12, true) + 8 + view.byteOffset;
      return new Float32Array(baked.bytes.buffer.slice(start, start + accessor.count * size * 4));
    };
    const slides = clip.channels
      .filter((c: any) => c.target.path === 'translation')
      .map((c: any) => {
        const { attributes } = json.meshes[json.nodes[c.target.node].mesh].primitives[0];
        const sampler = clip.samplers[c.sampler];
        const [positions, uvs] = [floats(attributes.POSITION), floats(attributes.TEXCOORD_0)];
        // The repeats over one glTF metre, and the texture that starts at the scene's origin.
        const scale = (uvs[2] - uvs[0]) / (positions[3] - positions[0]);
        const [scaleX, scaleZ] = [scale, Math.abs(scale)];
        const at = (x: number, z: number) => [
          uvs[0] - (positions[0] + x) * scaleX,
          uvs[1] - (positions[2] + z) * scaleZ,
        ];
        const [t, v] = [floats(sampler.input), floats(sampler.output)];
        return {
          layer: json.nodes[c.target.node].name.split('_')[1],
          start: t[0],
          end: t[1],
          first: at(v[0], v[2]),
          last: at(v[3], v[5]),
        };
      });
    const layers = [...new Set(slides.map((s: any) => s.layer))];
    expect(layers.length).toBeGreaterThan(1);
    for (const layer of layers) {
      const turns = slides.filter((s: any) => s.layer === layer);
      expect(turns[0].start).toBe(0);
      // The turns fill the clip end to end, and each starts on the texture the one before
      // ended on, whole repeats aside; the last leads into the first.
      turns.forEach((turn: any, k: number) => {
        const next = turns[(k + 1) % turns.length];
        if (k + 1 < turns.length) expect(next.start).toBeCloseTo(turn.end, 4);
        for (const axis of [0, 1]) {
          const jump = next.first[axis] - turn.last[axis];
          expect(jump - Math.round(jump)).toBeCloseTo(0, 3);
        }
        expect(turn.last).not.toEqual(turn.first);
      });
    }
    const clipEnd = Math.max(...clip.samplers.map((s: any) => json.accessors[s.input].max[0]));
    expect(slides.at(-1).end).toBeCloseTo(clipEnd, 4);
    const material = json.materials[json.meshes[slides.length].primitives[0].material];
    expect(material.normalTexture).toBeDefined();
    // Still waves under the moving ones would make the water look still.
    const base = json.materials[json.meshes[json.nodes[0].mesh].primitives[0].material];
    expect(base.normalTexture).toBeUndefined();
    // The explorer draws the farthest node first, and a slide moves a ripple's node sideways:
    // each surface's node sits well below the next one's, so the still water never covers the
    // ripples. The meshes make up for it and all lie at the water's level.
    const heightOf = (name: string) => json.nodes.find((n: any) => n.name === name).translation[1];
    expect(heightOf('ripples_0_0') - heightOf('water')).toBeGreaterThan(5);
    expect(heightOf('ripples_1_0') - heightOf('ripples_0_0')).toBeGreaterThan(5);
    // The Unity client sorts by the middle of the mesh's bounds instead.
    const middleOf = (name: string) => {
      const node = json.nodes.find((n: any) => n.name === name);
      const { min, max } = json.accessors[json.meshes[node.mesh].primitives[0].attributes.POSITION];
      return (min[1] + max[1]) / 2 + node.translation[1];
    };
    expect(middleOf('ripples_0_0') - middleOf('water')).toBeGreaterThan(5);
    expect(middleOf('ripples_1_0') - middleOf('ripples_0_0')).toBeGreaterThan(5);
    for (const node of json.nodes) {
      const { POSITION } = json.meshes[node.mesh].primitives[0].attributes;
      expect(floats(POSITION)[1] + node.translation[1]).toBeCloseTo(0, 1);
    }
    // With the animation stopped, as in the editor, one copy of each layer shows.
    const atRest = ripples.filter((n: any) => n.scale[0] === 1).map((n: any) => n.name);
    expect(atRest).toEqual(['ripples_0_0', 'ripples_1_0']);
  });

  it('keeps the edge of the sliding ripples out of the water, so they jump back unseen', () => {
    const f = bowl();
    const body: WaterBody = { id: 'pond', x: 8, z: 8, level: 1.5, style: 'lake' };
    const { origin, rippleRects } = waterMesh(f, body)!;
    const region = floodRegion(f, body);
    const dv = new DataView(bakeWater(f, body)!.bytes.buffer);
    const jsonLength = dv.getUint32(12, true);
    const json = JSON.parse(new TextDecoder().decode(new Uint8Array(dv.buffer, 20, jsonLength)));
    const { channels, samplers } = json.animations[0];
    const slides = channels
      .filter((c: any) => c.target.path === 'translation')
      .flatMap((c: any) => {
        const { bufferView } = json.accessors[samplers[c.sampler].output];
        const at = 28 + jsonLength + json.bufferViews[bufferView].byteOffset;
        const v = [0, 1, 2, 3, 4, 5].map(i => dv.getFloat32(at + i * 4, true));
        return [
          [-v[0], v[2]],
          [-v[3], v[5]],
        ];
      });
    expect(origin.x).toBeCloseTo(8);
    for (let i = 0; i < region.length; i++) {
      if (!region[i]) continue;
      const x = f.xOf(i % f.columns);
      const z = f.zOf(Math.floor(i / f.columns));
      for (const [dx, dz] of slides) {
        const covered = rippleRects.some(
          r => x - dx >= r.x0 && x - dx <= r.x1 && z - dz >= r.z0 && z - dz <= r.z1,
        );
        expect(covered).toBe(true);
      }
    }
  });

  it('keeps the ripples in the scene all through their slide, and hides their edge there', () => {
    const f = field();
    f.heights.fill(0);
    const body: WaterBody = { id: 'sea', x: 8, z: 8, level: 0.5, style: 'lake' };
    const { rippleRects, borderRects } = waterMesh(f, body)!;
    const inside = (rects: typeof rippleRects, x: number, z: number) =>
      rects.some(r => x >= r.x0 && x <= r.x1 && z >= r.z0 && z <= r.z1);
    const slides = [
      [8.5 / 18, 0],
      [-8.5 / 18, 0],
      [0, 6 / 18],
      [0, -6 / 18],
    ];
    const [far, end] = [f.xOf(f.columns - 1), f.zOf(f.rows - 1)];
    for (const { x0, z0, x1, z1 } of rippleRects) {
      for (const [dx, dz] of slides) {
        expect(Math.min(x0 + dx - f.xOf(0), z0 + dz - f.zOf(0))).toBeGreaterThanOrEqual(0);
        expect(Math.max(x1 + dx - far, z1 + dz - end)).toBeLessThanOrEqual(0);
      }
    }
    for (let x = 0.1; x < 16; x += 0.3) {
      for (let z = 0.1; z < 16; z += 0.3) {
        const always = slides.every(([dx, dz]) => inside(rippleRects, x - dx, z - dz));
        expect(always || inside(borderRects, x, z)).toBe(true);
      }
    }
    // A pond away from the border needs none of that.
    expect(waterMesh(bowl(), { ...body, level: 1.5 })!.borderRects).toEqual([]);
  });

  it('builds the ripples of open water from few rectangles, however large the scene', () => {
    const open = (parcels: number) => {
      const layout = Array.from({ length: parcels * parcels }, (_, i) => ({
        x: i % parcels,
        y: Math.floor(i / parcels),
      }));
      const f = new TerrainField({ base: { x: 0, y: 0 }, parcels: layout }, undefined, 0.25);
      const body: WaterBody = { id: 'sea', x: 8, z: 8, level: 0.5, style: 'lake' };
      return waterMesh(f, body)!;
    };
    for (const { rippleRects, borderRects } of [open(1), open(6)]) {
      expect(rippleRects.length).toBeLessThanOrEqual(4);
      expect(borderRects.length).toBeLessThanOrEqual(8);
    }
  });

  it('finds the water that lies under other water', () => {
    const f = bowl();
    const at = (id: string, x: number, level: number): WaterBody => ({
      id,
      x,
      z: 8,
      level,
      style: 'lake',
    });
    const covered = (...bodies: WaterBody[]) => [...coveredWater(f, bodies)];
    expect(covered(at('low', 8, 0.5), at('high', 9, 1.5))).toEqual(['low']);
    expect(covered(at('first', 8, 1.5), at('again', 9, 1.5))).toEqual(['again']);
    // The ground past the rim is another hollow: water there covers nothing in the bowl.
    expect(covered(at('low', 8, 0.5), at('outside', 1, 1.5))).toEqual([]);
  });

  it('slides no ripples over a dry hollow away from the water', () => {
    const f = bowl();
    // Everything past the rim is lower than the water, and dry.
    const body: WaterBody = { id: 'pond', x: 8, z: 8, level: 1.5, style: 'lake' };
    const { rippleRects } = waterMesh(f, body)!;
    const slide = 0.5;
    for (const { x0, z0, x1, z1 } of rippleRects) {
      for (const x of [x0 - slide, x1 + slide]) {
        for (const z of [z0, z1]) expect(Math.hypot(x - 8, z - 8)).toBeLessThan(6);
      }
    }
  });

  it('colours the water by depth from an image in the model, not from its vertices', () => {
    // The Unity client ignores vertex colours: there, a white material would stay white.
    const { shallow, deep } = WATER_DEPTH_COLOURS.tropical;
    const body: WaterBody = {
      id: 'pond',
      x: 8,
      z: 8,
      level: 1.5,
      style: 'tropical',
      shallow,
      deep,
      depthRange: 1,
    };
    const { bytes } = bakeWater(bowl(), body)!;
    const dv = new DataView(bytes.buffer, bytes.byteOffset);
    const jsonLength = dv.getUint32(12, true);
    const json = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + jsonLength)));
    const viewOf = (index: number) => {
      const { byteOffset, byteLength } = json.bufferViews[index];
      return bytes.slice(28 + jsonLength + byteOffset, 28 + jsonLength + byteOffset + byteLength);
    };
    const { attributes, material } = json.meshes[json.nodes[0].mesh].primitives[0];
    expect(attributes.COLOR_0).toBeUndefined();
    const { index } = json.materials[material].pbrMetallicRoughness.baseColorTexture;
    const png = viewOf(json.images[json.textures[index].source].bufferView);
    const width = new DataView(png.buffer).getUint32(16);
    // The header's chunk ends at 33; the pixels' chunk follows, its data after 8 bytes.
    const data = png.subarray(41, 41 + new DataView(png.buffer).getUint32(33));
    const row = new Uint8Array(inflateSync(data)).subarray(1, 1 + width * 4);
    const linear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    const pixel = (x: number) =>
      [...row.subarray(x * 4, x * 4 + 4)].map((c, i) => (i === 3 ? c / 255 : linear(c / 255)));
    shallow.forEach((c, i) => expect(pixel(0)[i]).toBeCloseTo(c, 1));
    deep.forEach((c, i) => expect(pixel(width - 1)[i]).toBeCloseTo(c, 1));
    // The deepest water reads the image's last pixel, and the shore stays near its first.
    const u = [...new Float32Array(viewOf(json.accessors[attributes.TEXCOORD_0].bufferView).buffer)]
      .filter((_, i) => i % 2 === 0)
      .map(value => value * width);
    expect(Math.max(...u)).toBeCloseTo(width - 0.5, 3);
    expect(Math.min(...u)).toBeCloseTo(0.5, 3);
  });
});

describe('heightPicture', () => {
  it('draws the heights a cropped heightmap applies, north up, and leaves unowned ground clear', () => {
    // An L of three parcels: the north-east one is not the scene's.
    const layout = {
      base: { x: 0, y: 0 },
      parcels: [
        { x: 0, y: 0 },
        { x: 1, y: 0 },
        { x: 0, y: 1 },
      ],
    };
    const f = new TerrainField(layout, { lock: false, falloff: 0 }, LEGACY_CELL_SIZE);
    // A wide image, black on its left and white on its right, cropped to the square scene.
    const image = { width: 4, height: 1, data: new Float32Array([0, 0.25, 0.75, 1]) };
    setHeights(
      f,
      generate(f, { kind: 'heightmap', image, low: 0, high: 8, fit: 'crop', smooth: 0 }).heights,
    );
    const picture = heightPicture(f, 0, 8);
    expect(picture.width).toBe(picture.height);
    const at = (px: number, py: number) => picture.pixels[(py * picture.width + px) * 4];
    const alpha = (px: number, py: number) => picture.pixels[(py * picture.width + px) * 4 + 3];
    const last = picture.width - 1;
    // Bottom-left (south-west) is in the scene; top-right (north-east) is not.
    expect(alpha(0, last)).toBe(255);
    expect(alpha(last, 0)).toBe(0);
    // Each opaque pixel is the applied height where it stands.
    for (const [px, py] of [
      [0, last],
      [last, last],
      [3, 3],
      [last >> 1, last],
    ]) {
      const x = f.xOf(0) + ((px + 0.5) / picture.width) * 32;
      const z = f.zOf(0) + 32 * (1 - (py + 0.5) / picture.height);
      expect(at(px, py)).toBe(Math.round((f.sample(x, z) / 8) * 255));
    }
    // Crop keeps the middle of the wide image: neither pure black nor pure white shows.
    expect(at(0, last)).toBeGreaterThan(0);
    expect(at(last, last)).toBeLessThan(255);
  });
});

describe('paint from an image', () => {
  it('paints the layer where the image is light, keeps the rest and locked ground', () => {
    const f = new TerrainField(one, undefined, 0.5);
    // White on the west half of the image, black on the east.
    const image = { width: 2, height: 1, data: new Float32Array([1, 0]) };
    f.flags[f.cellIndex(0, 5)] |= CELL_LOCK;
    const changed = paintFromImage(f, 2, { image, fit: 'stretch', threshold: 0.5 });
    expect(changed).toEqual([{ x: 0, y: 0 }]);
    expect(f.paint[f.cellIndex(1, 5)]).toBe(2);
    expect(f.flags[f.cellIndex(1, 5)] & CELL_HAND).toBe(CELL_HAND);
    expect(f.paint[f.cellIndex(30, 5)]).toBe(0);
    expect(f.paint[f.cellIndex(0, 5)]).toBe(0);
    // Painting again changes nothing.
    expect(paintFromImage(f, 2, { image, fit: 'stretch', threshold: 0.5 })).toEqual([]);
  });
});
