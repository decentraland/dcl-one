import { describe, expect, it } from "vitest";

import {
  NATIVE_MAX_EXPIRATION_MS,
  nativeConfirmationCode,
  nativeReaderHash,
  parseNativeRequest,
} from "./native-request";

const NOW = Date.parse("2026-12-25T00:00:00.000Z");
const request = {
  id: "0123456789abcdef0123456789abcdef",
  ephemeral: "0x00000000000000000000000000000000000000AB",
  expiration: "2027-01-01T00:00:00.000Z",
  reader: nativeReaderHash("11".repeat(32)),
};

describe("a native sign-in request", () => {
  // The scene CLI pins the same two values (deploy_rights.rs, the_code_and_the_reader_match_the_authorize_page).
  it("should derive the reader and the code the scene CLI derives", () => {
    expect(request.reader).toBe("3138bb9bc78df27c473ecfd1410f7bd45ebac1f59cf3ff9cfe4db77aab7aedd3");
    expect(nativeConfirmationCode(request)).toBe("007628");
  });

  it("should give another session key another code", () => {
    const other = { ...request, ephemeral: "0x00000000000000000000000000000000000000ac" };
    expect(nativeConfirmationCode(other)).not.toBe(nativeConfirmationCode(request));
  });

  it("should accept a request for a session's own length", () => {
    expect(parseNativeRequest(request, NOW)).toEqual(request);
  });

  it("should refuse a delegation longer than a session", () => {
    const expiration = new Date(NOW + NATIVE_MAX_EXPIRATION_MS + 60_000).toISOString();
    expect(parseNativeRequest({ ...request, expiration }, NOW)).toBeNull();
    expect(parseNativeRequest({ ...request, expiration: new Date(NOW + 31 * 24 * 3_600_000).toISOString() }, NOW))
      .toBeNull();
  });

  it("should refuse a request that names no reader", () => {
    expect(parseNativeRequest({ ...request, reader: undefined }, NOW)).toBeNull();
    expect(parseNativeRequest({ ...request, reader: "abc" }, NOW)).toBeNull();
  });
});
