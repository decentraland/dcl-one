import type { z } from "zod";

/**
 * A field the upstream may omit or send as `null` (the lambdas' `nullable`). Both parse to `undefined`; a present value of the wrong type still fails.
 */
export const absentWhenNull = <T extends z.ZodType>(schema: T) =>
  schema
    .nullish()
    .transform((v) => v ?? undefined)
    .optional();
