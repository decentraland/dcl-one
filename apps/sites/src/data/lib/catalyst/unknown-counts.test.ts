import { describe, expect, it } from "vitest";

import { EventRecordSchema, V1EventRecordSchema } from "./generated-schemas/events";
import { DestinationSchema, PlaceRowSchema, WorldRowSchema } from "./generated-schemas/places";

// While the population is unknown the server answers `null`, never 0, for a
// count it cannot tell: a row that carries it must still parse, or the page
// drops the whole row.
describe("when the population is unknown", () => {
  describe("and an event row lists who is there", () => {
    it.each([
      ["an /api event", EventRecordSchema],
      ["a /v1 event", V1EventRecordSchema],
    ])("should accept null connected_addresses on %s", (_name, schema) => {
      const field = schema.shape.connected_addresses;
      expect(field.safeParse(null).success).toBe(true);
      expect(field.safeParse([]).success).toBe(true);
      expect(field.safeParse(["0x0000000000000000000000000000000000000001"]).success).toBe(true);
      expect(field.safeParse(undefined).success).toBe(true);
    });
  });

  describe("and a place row counts who is there", () => {
    it.each([
      ["a destination", DestinationSchema],
      ["a place", PlaceRowSchema],
    ])("should accept null user_count and connected_addresses on %s", (_name, schema) => {
      expect(schema.shape.user_count.safeParse(null).success).toBe(true);
      expect(schema.shape.user_count.safeParse(0).success).toBe(true);
      expect(schema.shape.connected_addresses.safeParse(null).success).toBe(true);
      expect(schema.shape.connected_addresses.safeParse([]).success).toBe(true);
    });

    it("should accept null user_count on a world", () => {
      expect(WorldRowSchema.shape.user_count.safeParse(null).success).toBe(true);
      expect(WorldRowSchema.shape.user_count.safeParse(0).success).toBe(true);
    });
  });
});
