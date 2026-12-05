// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";

import {
  parseReferrer,
  REFERRER_STORAGE_KEY,
  resolveReferrer,
  signInReferrer,
  storeReferrer,
  withReferrer,
} from "./referrer";

const WALLET = "0xAbCdEf0123456789abcdef0123456789ABCDEF01";
const LOWER = WALLET.toLowerCase();
const OTHER = `0x${"2".repeat(40)}`;

afterEach(() => window.sessionStorage.clear());

describe("parseReferrer", () => {
  it("accepts exactly a wallet address, lowercased", () => {
    expect(parseReferrer(WALLET)).toBe(LOWER);
  });

  it.each([null, undefined, "", "alice", `${LOWER}0`, LOWER.slice(0, 41), ` ${LOWER}`, `${LOWER}?x=1`])(
    "refuses %j",
    (value) => {
      expect(parseReferrer(value)).toBeNull();
    },
  );
});

describe("signInReferrer", () => {
  it("reads the query's referrer, lowercased", () => {
    expect(signInReferrer(new URLSearchParams({ referrer: WALLET }))).toBe(LOWER);
  });

  it("lets the provider state's referrer win over the query's", () => {
    expect(signInReferrer(new URLSearchParams({ referrer: WALLET }), OTHER)).toBe(OTHER);
  });

  it("falls back to the query without a state referrer", () => {
    expect(signInReferrer(new URLSearchParams({ referrer: WALLET }), null)).toBe(LOWER);
  });

  it("yields none for anything but a wallet address", () => {
    expect(signInReferrer(new URLSearchParams({ referrer: "alice.dcl.eth" }))).toBeNull();
    expect(signInReferrer(new URLSearchParams())).toBeNull();
    expect(signInReferrer(new URLSearchParams({ referrer: WALLET }), "alice.dcl.eth")).toBe(LOWER);
  });
});

describe("storeReferrer", () => {
  it("keeps a valid referrer for the tab", () => {
    storeReferrer(WALLET);
    expect(window.sessionStorage.getItem(REFERRER_STORAGE_KEY)).toBe(LOWER);
    expect(resolveReferrer("")).toBe(LOWER);
  });

  it("clears an earlier referrer when given none or an invalid one", () => {
    storeReferrer(WALLET);
    storeReferrer("not-a-wallet");
    expect(window.sessionStorage.getItem(REFERRER_STORAGE_KEY)).toBeNull();
    storeReferrer(WALLET);
    storeReferrer(null);
    expect(window.sessionStorage.getItem(REFERRER_STORAGE_KEY)).toBeNull();
  });
});

describe("resolveReferrer", () => {
  it("prefers the query's referrer", () => {
    storeReferrer(OTHER);
    expect(resolveReferrer(`?referrer=${WALLET}`)).toBe(LOWER);
  });

  it("falls back to the stored referrer when the query has none", () => {
    storeReferrer(OTHER);
    expect(resolveReferrer("?os=Windows")).toBe(OTHER);
  });

  it("yields none for an invalid query referrer and clears the stored one", () => {
    storeReferrer(OTHER);
    expect(resolveReferrer("?referrer=nope")).toBeNull();
    expect(window.sessionStorage.getItem(REFERRER_STORAGE_KEY)).toBeNull();
  });
});

describe("withReferrer", () => {
  it("leaves a URL alone without a referrer", () => {
    expect(withReferrer("/play/", null)).toBe("/play/");
  });

  it("sets the referrer on a path, keeping its query and fragment", () => {
    expect(withReferrer("/download_success?os=Windows&arch=amd64#top", LOWER)).toBe(
      `/download_success?os=Windows&arch=amd64&referrer=${LOWER}#top`,
    );
  });

  it("replaces a referrer already there instead of adding a second", () => {
    expect(withReferrer(`/play/?referrer=${OTHER}`, LOWER)).toBe(`/play/?referrer=${LOWER}`);
  });

  it("keeps an absolute URL absolute", () => {
    expect(withReferrer("https://cdn.example.org/launcher-rust/Decentraland_installer.exe", LOWER)).toBe(
      `https://cdn.example.org/launcher-rust/Decentraland_installer.exe?referrer=${LOWER}`,
    );
  });
});
