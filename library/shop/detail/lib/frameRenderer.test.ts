import { describe, expect, it } from "vitest";
import { frameRenderer, rendererOptions } from "./frameRenderer";

const ok = { webgl: true, full: true };
const none = { bevy: false, unity: false };
const bevyFailed = { bevy: true, unity: false };

describe("frameRenderer", () => {
  it("shows the still image without WebGL", () => {
    expect(frameRenderer({ webgl: false, full: null }, true, none)).toBe("none");
  });

  it("asks for Bevy at once, without waiting for the flag or the device probe", () => {
    expect(frameRenderer({ webgl: true, full: null }, null, none)).toBe("bevy");
  });

  it("asks for Bevy on a light device", () => {
    expect(frameRenderer({ webgl: true, full: false }, true, none)).toBe("bevy");
  });

  it("falls back to Unity once Bevy failed, with the flag on, on a full device", () => {
    expect(frameRenderer(ok, true, bevyFailed)).toBe("unity");
  });

  it("waits while the flag is not read yet after Bevy failed", () => {
    expect(frameRenderer(ok, null, bevyFailed)).toBeNull();
  });

  it("waits while the device class is not known yet after Bevy failed", () => {
    expect(frameRenderer({ webgl: true, full: null }, true, bevyFailed)).toBeNull();
  });

  it("shows the still image after Bevy failed with the flag off or unreadable", () => {
    expect(frameRenderer(ok, false, bevyFailed)).toBe("none");
  });

  it("shows the still image after Bevy failed on a light device", () => {
    expect(frameRenderer({ webgl: true, full: false }, true, bevyFailed)).toBe("none");
  });

  it("shows the still image once both renderers failed", () => {
    expect(frameRenderer(ok, true, { bevy: true, unity: true })).toBe("none");
  });
});

describe("rendererOptions", () => {
  it("asks for Bevy in the given mode", () => {
    expect(rendererOptions("bevy", "marketplace")).toEqual({ bevy: true, unity: undefined, unityMode: "marketplace" });
  });

  it("asks for Unity in the given mode", () => {
    expect(rendererOptions("unity", "builder")).toEqual({ bevy: undefined, unity: true, unityMode: "builder" });
  });
});
