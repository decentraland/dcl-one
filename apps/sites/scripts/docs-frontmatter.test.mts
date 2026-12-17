import { describe, expect, it } from "vitest";
import { fmField } from "./docs-frontmatter.mts";

describe("when reading a front matter field", () => {
  describe("and the value is on the field's own line", () => {
    it("should return it without surrounding quotes", () => {
      expect(fmField('\ntitle: "Scene Editor"\ndescription: How to use the Scene Editor\n', "title")).toBe("Scene Editor");
      expect(fmField("\ndescription: How to use the Scene Editor\n", "description")).toBe("How to use the Scene Editor");
    });
  });

  describe("and the value is a folded block", () => {
    it("should join its lines with spaces instead of returning the block marker", () => {
      const fm = "\ndescription: >-\n  Learn how to build\n  scenes for Decentraland.\nicon: hammer\n";
      expect(fmField(fm, "description")).toBe("Learn how to build scenes for Decentraland.");
    });

    it("should stop at the next field", () => {
      expect(fmField("\ndescription: >\n  First\nicon: hammer\n", "icon")).toBe("hammer");
    });

    it("should keep a blank line as a paragraph break", () => {
      expect(fmField("\ndescription: >-\n  First\n\n  Second\n", "description")).toBe("First\nSecond");
    });
  });

  describe("and the value is a literal block", () => {
    it("should keep its line breaks", () => {
      expect(fmField("\ndescription: |\n  First\n  Second\n", "description")).toBe("First\nSecond");
    });
  });

  describe("and the block has no lines", () => {
    it("should return null if another field follows", () => {
      expect(fmField("\ndescription: >-\nicon: hammer\n", "description")).toBeNull();
    });

    it("should return null if the front matter ends there", () => {
      expect(fmField("\ndescription: >-", "description")).toBeNull();
    });
  });

  describe("and the field has no value", () => {
    it("should return null", () => {
      expect(fmField("\ndescription:\nicon: hammer\n", "description")).toBeNull();
    });
  });

  describe("and the field is absent", () => {
    it("should return null, ignoring a nested key of the same name", () => {
      expect(fmField("\nlayout:\n  description:\n    visible: true\n", "description")).toBeNull();
    });
  });

  describe("and a plain value only starts like a block marker", () => {
    it("should return the value", () => {
      expect(fmField("\ndescription: > 5 players can join\n", "description")).toBe("> 5 players can join");
    });
  });

  describe("and the source has Windows line endings", () => {
    it("should read the block the same way", () => {
      expect(fmField("\r\ndescription: >-\r\n  First\r\n  Second\r\n", "description")).toBe("First Second");
    });
  });
});
