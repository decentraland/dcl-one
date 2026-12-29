import { describe, expect, it } from "vitest";
import { fmField } from "./docs-frontmatter.mts";

const description = (fm: string) => fmField(fm, "description");

describe("when reading a front matter field", () => {
  describe("and the value is on the field's own line", () => {
    it("should return it without surrounding quotes", () => {
      expect(fmField('\ntitle: "Scene Editor"\ndescription: How to use the Scene Editor\n', "title")).toBe("Scene Editor");
      expect(description("\ndescription: How to use the Scene Editor\n")).toBe("How to use the Scene Editor");
    });

    it("should return a value that only starts like a block header", () => {
      expect(description("\ndescription: > 5 players can join\n")).toBe("> 5 players can join");
      expect(description("\ndescription: >-#not a comment\n")).toBe(">-#not a comment");
      expect(description("\ndescription: >0\n")).toBe(">0");
    });

    it.each([["description:"], ["description:    "], ['description: "   "'], ["description: ''"]])("should return null for %j", (line) => {
      expect(description(`\n${line}\nicon: hammer\n`)).toBeNull();
    });
  });

  describe("and the field is absent", () => {
    it("should return null, ignoring a nested key of the same name", () => {
      expect(description("\nlayout:\n  description:\n    visible: true\n")).toBeNull();
    });
  });

  describe("and the value is a folded block", () => {
    it("should join its lines with spaces instead of returning the block header", () => {
      expect(description("\ndescription: >-\n  Learn how to build\n  scenes for Decentraland.\nicon: hammer\n")).toBe(
        "Learn how to build scenes for Decentraland.",
      );
    });

    it("should stop at the next field", () => {
      expect(fmField("\ndescription: >\n  First\nicon: hammer\n", "icon")).toBe("hammer");
      expect(description("\ndescription: >\n  First\nicon: hammer\n")).toBe("First");
    });

    it("should keep one line break for each empty line between paragraphs", () => {
      expect(description("\ndescription: >-\n  First\n  line\n\n  Second\n")).toBe("First line\nSecond");
      expect(description("\ndescription: >-\n  First\n\n\n  Second\n\n  Third\n")).toBe("First\n\nSecond\nThird");
    });

    it("should keep the line breaks around a more-indented line", () => {
      expect(description("\ndescription: >-\n  Steps:\n    one\n    two\n  Done\n")).toBe("Steps:\n  one\n  two\nDone");
    });

    it("should drop the empty lines after the last line of text", () => {
      expect(description("\ndescription: >+\n  First\n\n\nicon: hammer\n")).toBe("First");
    });
  });

  describe("and the value is a literal block", () => {
    it("should keep its line breaks, empty lines and deeper indentation", () => {
      expect(description("\ndescription: |\n  First\n  Second\n\n    Third\n")).toBe("First\nSecond\n\n  Third");
    });
  });

  describe.each([[">-"], [">+"], [">"], ["|-"], ["|+"], ["|"], [">2"], ["|2"], [">2-"], [">-2"], ["|2-"], ["|+2"], [">- # note"], ["|2- # note"]])(
    "and the block header is %s",
    (header) => {
      it("should read the block, not return the header", () => {
        expect(description(`\ndescription: ${header}\n  Build scenes\nicon: hammer\n`)).toBe("Build scenes");
      });
    },
  );

  describe("and the header gives the indentation", () => {
    it("should keep the spaces past it as part of the text", () => {
      expect(description("\ndescription: |2\n    indented\n  plain\n")).toBe("indented\nplain");
      expect(description("\ndescription: |2\n  plain\n    indented\n")).toBe("plain\n  indented");
      expect(description("\ndescription: |1-\n   a\n  b\n")).toBe("a\n b");
    });

    it("should end the block at a line indented less than it says", () => {
      expect(description("\ndescription: >4-\n    Kept\n  dropped: true\n")).toBe("Kept");
    });
  });

  describe("and a line is indented less than the block", () => {
    it("should end the block there, leaving a comment or a nested key out", () => {
      expect(description("\ndescription: >-\n    Kept\n  # a comment\n    not part of it\n")).toBe("Kept");
      expect(description("\ndescription: |\n    Kept\n # a comment\n")).toBe("Kept");
    });
  });

  describe("and a comment starts at the margin", () => {
    it("should end the block", () => {
      expect(description("\ndescription: >-\n  Kept\n# a comment\n  not part of it\n")).toBe("Kept");
    });
  });

  describe("and the block has no text", () => {
    it.each([
      ["another field follows", "\ndescription: >-\nicon: hammer\n"],
      ["the front matter ends there", "\ndescription: >-"],
      ["its lines are only whitespace", "\ndescription: |\n  \n    \n\nicon: hammer\n"],
      ["its lines are empty", "\ndescription: >\n\n\nicon: hammer\n"],
    ])("should return null if %s", (_name, fm) => {
      expect(description(fm)).toBeNull();
    });
  });

  describe("and the source has Windows line endings", () => {
    it("should read the block the same way", () => {
      expect(description("\r\ndescription: >-\r\n  First\r\n  Second\r\n\r\n  Third\r\n")).toBe("First Second\nThird");
    });
  });
});
