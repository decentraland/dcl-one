
const BODY_SHAPE_URN = /:base-avatars:base(male|female)$/i

export function bodyShapesOf(reps: Array<{ bodyShapes?: string[] }> | undefined): string[] | undefined {
  if (reps == null) return undefined
  return [...new Set(reps.flatMap((r) => r.bodyShapes ?? []))]
}

export function splitBodyShape(urns: string[]): { bodyShape: string | undefined; wearables: string[] } {
  return { bodyShape: urns.find((u) => BODY_SHAPE_URN.test(u)), wearables: urns.filter((u) => !BODY_SHAPE_URN.test(u)) }
}

export function isCompatible(item: { category: string; bodyShapes?: string[] }, bodyShape: string | undefined): boolean {
  if (bodyShape == null || item.category === 'body_shape' || item.bodyShapes == null) return true
  const want = bodyShape.toLowerCase()
  return item.bodyShapes.some((b) => b.toLowerCase() === want)
}
