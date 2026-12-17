import { describe, expect, it } from "vitest";

import { toErrorMessage } from "./errors";

describe("when an error is converted to a message", () => {
  it("should return an Error's message", () => {
    expect(toErrorMessage(new Error("Request failed"), "Unknown error")).toBe("Request failed");
  });

  it("should preserve an empty Error message", () => {
    expect(toErrorMessage(new Error(""), "Unknown error")).toBe("");
  });

  it("should use the supplied fallback for null", () => {
    expect(toErrorMessage(null, "Unknown error")).toBe("Unknown error");
  });

  it("should use the supplied fallback for undefined", () => {
    expect(toErrorMessage(undefined, "Unknown error")).toBe("Unknown error");
  });

  it("should preserve a string", () => {
    expect(toErrorMessage("Request failed", "Unknown error")).toBe("Request failed");
  });

  it("should preserve an empty string", () => {
    expect(toErrorMessage("", "Unknown error")).toBe("");
  });

  it("should convert zero to a string", () => {
    expect(toErrorMessage(0, "Unknown error")).toBe("0");
  });

  it("should convert false to a string", () => {
    expect(toErrorMessage(false, "Unknown error")).toBe("false");
  });
});
