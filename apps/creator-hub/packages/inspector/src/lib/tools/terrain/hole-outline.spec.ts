import { describe, expect, it } from 'vitest';
import type { OutlineInput } from './hole-outline';
import { cellDiagonals, clipTriangles, holeOutline } from './hole-outline';

/** A flat 4 × 4 parcel of 1 m cells with the listed cells as holes. */
const input = (holes: [number, number][]): OutlineInput => {
  const set = new Set(holes.map(([i, j]) => `${i},${j}`));
  return {
    cells: 4,
    cellSize: 1,
    isHole: (i, j) => set.has(`${i},${j}`),
    heightAt: () => 2,
    diagonals: new Uint8Array(16),
  };
};

/** Total length of the outline. */
const length = (outline: ReturnType<typeof holeOutline>) =>
  outline.segments.reduce((n, s) => {
    const [a, b] = [s.points[0], s.points[s.points.length - 1]];
    return n + Math.hypot(b.x - a.x, b.z - a.z);
  }, 0);

describe('when cutting holes along a smooth outline', () => {
  it("should cut a lone hole cell as a diamond through its sides' midpoints", () => {
    const outline = holeOutline(input([[1, 1]]));
    expect(outline.segments).toHaveLength(4);
    expect(length(outline)).toBeCloseTo(4 * Math.SQRT1_2, 6);
    // The hole cell keeps its four corners; no other cell is cut.
    expect(outline.cuts.get(1 * 4 + 1)).toHaveLength(4);
    expect(outline.cuts.size).toBe(1);
  });

  it('should cut a staircase along its diagonal instead of in steps', () => {
    // Cells under the line i = j, a staircase seen from above.
    const outline = holeOutline(
      input([
        [0, 0],
        [1, 0],
        [1, 1],
        [2, 1],
        [2, 2],
      ]),
    );
    const diagonal = outline.segments.filter(s => s.normal[0] !== 0 && s.normal[1] !== 0);
    expect(diagonal.length).toBeGreaterThan(outline.segments.length / 2);
    // Ground cells inside the steps lose the corner the three hole cells surround.
    // Cell (1, 0) of the 4-wide grid.
    expect(outline.cuts.get(1)).toEqual([expect.any(Array)]);
  });

  it('should keep the ground between two holes that meet only at a corner', () => {
    const outline = holeOutline(
      input([
        [1, 1],
        [2, 2],
      ]),
    );
    // Each hole cell keeps its corner at the shared point, so ground passes between them.
    const first = outline.cuts.get(1 * 4 + 1)!;
    expect(first).toHaveLength(4);
    expect(outline.cuts.has(1 * 4 + 2)).toBe(false);
  });

  it("should bend the cut where it crosses the cell's own diagonal", () => {
    const base = input([[1, 1]]);
    const diagonals = new Uint8Array(16).fill(1);
    const outline = holeOutline({ ...base, diagonals, heightAt: (i, j) => 3 * i * j });
    const bent = outline.segments.filter(s => s.points.length === 3);
    // The (0,0)–(1,1) diagonal passes through two of the cell's corners.
    expect(bent).toHaveLength(2);
    const [a, mid, b] = bent[0].points;
    expect(mid.y).not.toBeCloseTo((a.y + b.y) / 2, 6);
  });

  it("should read each cell's diagonal from a triangle list", () => {
    // A 2 × 2 grid of vertices: one cell split along (0,0)–(1,1).
    expect(Array.from(cellDiagonals(Uint32Array.from([0, 1, 3, 0, 3, 2]), 2))).toEqual([1]);
    expect(Array.from(cellDiagonals(Uint32Array.from([0, 1, 2, 1, 3, 2]), 2))).toEqual([2]);
  });

  it('should clip triangles to the kept pieces with interpolated attributes', () => {
    const outline = holeOutline(input([[0, 0]]));
    // The cell (0,0) as two triangles, height rising with x.
    const mesh = {
      positions: [0, 0, 0, 1, 1, 0, 1, 1, 1, 0, 0, 1],
      normals: [0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0],
    };
    const kept = clipTriangles(
      mesh,
      [0, 2, 1, 0, 3, 2],
      outline.cuts,
      (x, z) => Math.floor(z) * 4 + Math.floor(x),
    );
    // A lone hole cell keeps its four corners, each a triangle of an eighth of the cell.
    let area = 0;
    for (let t = 0; t < kept.length; t += 3) {
      const [a, b, c] = [kept[t], kept[t + 1], kept[t + 2]];
      const ab = [
        mesh.positions[b * 3] - mesh.positions[a * 3],
        mesh.positions[b * 3 + 2] - mesh.positions[a * 3 + 2],
      ];
      const ac = [
        mesh.positions[c * 3] - mesh.positions[a * 3],
        mesh.positions[c * 3 + 2] - mesh.positions[a * 3 + 2],
      ];
      area += Math.abs(ab[0] * ac[1] - ab[1] * ac[0]) / 2;
    }
    expect(area).toBeCloseTo(4 * 0.125, 6);
    // A new vertex at x = 0.5 sits halfway up the slope.
    const halfway = [];
    for (let v = 4; v < mesh.positions.length / 3; v++) {
      if (Math.abs(mesh.positions[v * 3] - 0.5) < 1e-9) halfway.push(mesh.positions[v * 3 + 1]);
    }
    expect(halfway.every(y => Math.abs(y - 0.5) < 1e-9)).toBe(true);
  });
});
