import { z } from "zod";

export const HOT_SCENES_PATH = "/hot-scenes";

export const ownContentFile = (url: string | null | undefined): string => {
  const hash = /\/contents\/+([A-Za-z0-9]+)$/.exec(url ?? "")?.[1];
  return hash ? `/content/contents/${hash}` : "";
};

const Parcel = z.tuple([z.number(), z.number()]);

/**
 * One scene row a page can render. A row without a name is not a card; only a content file is an image.
 */
export const HotScene = z.object({
  id: z.string(),
  name: z.string(),
  baseCoords: Parcel,
  usersTotalCount: z.number(),
  parcels: z.array(Parcel),
  thumbnail: z.string().nullish().transform(ownContentFile),
});
export type HotScene = z.infer<typeof HotScene>;

export function hotSceneRows<T>(row: z.ZodType<T>, raw: unknown): T[] {
  return z.array(z.unknown()).parse(raw).flatMap((value) => {
    const result = row.safeParse(value);
    return result.success ? [result.data] : [];
  });
}
