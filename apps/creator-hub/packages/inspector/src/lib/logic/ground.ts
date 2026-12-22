/**
 * Ground the editor places items on, beside the scene's floor at height 0: a terrain, say.
 * Editor tools provide it (`EditorTool.ground`), and drops and free drags read it, in every
 * viewport. Positions are scene coordinates in metres.
 */

export type GroundRay = {
  origin: { x: number; y: number; z: number };
  direction: { x: number; y: number; z: number };
};

export type GroundProvider = {
  /** The ground's height at a scene position, or null where it has none. */
  heightAt(x: number, z: number): number | null;
  /** Whether the ground has a hole at a scene position, open to what is below. */
  hasHole?(x: number, z: number): boolean;
  /** Where a ray first meets the ground, or null when it misses. */
  raycast(ray: GroundRay): { x: number; y: number; z: number } | null;
};

const providers = new Set<GroundProvider>();

/** Add a ground; the returned function removes it. */
export function addGround(provider: GroundProvider): () => void {
  providers.add(provider);
  return () => {
    providers.delete(provider);
  };
}

/** The highest ground at a scene position, or null where no provider has any. */
export function groundHeightAt(x: number, z: number): number | null {
  let best: number | null = null;
  for (const provider of providers) {
    const height = provider.heightAt(x, z);
    if (height !== null && (best === null || height > best)) best = height;
  }
  return best;
}

/** Whether a ground has a hole at a scene position, and no other ground covers it. */
export function groundHasHole(x: number, z: number): boolean {
  if (groundHeightAt(x, z) !== null) return false;
  return [...providers].some(provider => provider.hasHole?.(x, z) ?? false);
}

/** The nearest point where a ray meets any ground, or null. */
export function raycastGround(ray: GroundRay): { x: number; y: number; z: number } | null {
  let best: { x: number; y: number; z: number } | null = null;
  let bestDistance = Infinity;
  for (const provider of providers) {
    const hit = provider.raycast(ray);
    if (!hit) continue;
    const distance = Math.hypot(hit.x - ray.origin.x, hit.y - ray.origin.y, hit.z - ray.origin.z);
    if (distance < bestDistance) {
      best = hit;
      bestDistance = distance;
    }
  }
  return best;
}
