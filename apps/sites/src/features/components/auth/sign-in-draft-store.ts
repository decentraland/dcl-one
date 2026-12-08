import { z } from "zod";

export function signInDraftStore<Schema extends z.ZodType>(key: string, schema: Schema, maxAgeMs: number) {
  const Stored = z.object({ value: schema, returnTo: z.string(), expiresAt: z.number() });
  return {
    save(returnTo: string, value: z.input<Schema>): boolean {
      try {
        sessionStorage.setItem(key, JSON.stringify({ value, returnTo, expiresAt: Date.now() + maxAgeMs }));
        return true;
      } catch {
        return false;
      }
    },
    take(returnTo: string): z.output<Schema> | null {
      try {
        const raw = sessionStorage.getItem(key);
        if (raw === null) return null;
        const result = Stored.safeParse(JSON.parse(raw));
        if (!result.success || result.data.expiresAt <= Date.now()) {
          sessionStorage.removeItem(key);
          return null;
        }
        if (result.data.returnTo !== returnTo) return null;
        sessionStorage.removeItem(key);
        return (result.data as { value: z.output<Schema> }).value;
      } catch {
        return null;
      }
    },
  };
}
