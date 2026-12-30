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

  describe("and the value continues on the following lines", () => {
    it("should read a quoted value up to its closing quote", () => {
      expect(description('\ndescription: "Three-lane racing, and persistent\n  leaderboard data."\nicon: hammer\n')).toBe(
        "Three-lane racing, and persistent leaderboard data.",
      );
      expect(description("\ndescription: 'It''s first,\n\n  # second'\n")).toBe("It's first, # second");
      expect(description('\ndescription: "Say \\"hi\\" to every\\\n  one"\n')).toBe('Say "hi" to everyone');
    });

    it("should read a plain value up to the next field or comment", () => {
      expect(description("\ndescription: Build scenes\n  and wearables.\nicon: hammer\n")).toBe("Build scenes and wearables.");
      expect(description("\ndescription: Build scenes\n  # a comment\n  not part of it\n")).toBe("Build scenes");
      expect(description("\ndescription: Build scenes\n# a comment\n  not part of it\n")).toBe("Build scenes");
    });

    it("should read a value that starts on the line after the key", () => {
      expect(description("\ndescription:\n  Build scenes\n  and wearables.\nicon: hammer\n")).toBe("Build scenes and wearables.");
      expect(description('\ndescription:\n  "Note: build\n  scenes"\nicon: hammer\n')).toBe("Note: build scenes");
    });

    it.each([["  visible: true"], ["  - one"]])("should return null for the nested value %j", (line) => {
      expect(description(`\ndescription:\n${line}\nicon: hammer\n`)).toBeNull();
    });

    it("should leave a comment on the key's line out, and keep a # inside a word", () => {
      expect(description('\ndescription: "Build scenes" # a comment\n')).toBe("Build scenes");
      expect(description("\ndescription: Build in C# # a comment\n")).toBe("Build in C#");
    });

    it("should keep a quote that only ends a plain value", () => {
      expect(description('\ndescription: Select "Build"\n')).toBe('Select "Build"');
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

    it("should join paragraphs and more-indented lines with one space", () => {
      expect(description("\ndescription: >-\n  First\n  line\n\n\n  Second\n")).toBe("First line Second");
      expect(description("\ndescription: >-\n  Steps:\n    one\n    two\n  Done\n")).toBe("Steps: one two Done");
    });

    it("should drop the empty lines after the last line of text", () => {
      expect(description("\ndescription: >+\n  First\n\n\nicon: hammer\n")).toBe("First");
    });
  });

  describe("and the value is a literal block", () => {
    it("should join its lines with one space, whichever the field", () => {
      expect(description("\ndescription: |\n  First\n  Second\n\n    Third\n")).toBe("First Second Third");
      expect(fmField("\ntitle: |\n  Scene\n  Editor\n", "title")).toBe("Scene Editor");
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
    it("should keep reading lines indented less than the first one", () => {
      expect(description("\ndescription: |2\n    indented\n  plain\n")).toBe("indented plain");
      expect(description("\ndescription: |1-\n   a\n  b\n")).toBe("a b");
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
      expect(description("\r\ndescription: >-\r\n  First\r\n  Second\r\n\r\n  Third\r\n")).toBe("First Second Third");
    });
  });
});
