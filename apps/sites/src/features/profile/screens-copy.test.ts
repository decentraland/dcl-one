import { describe, expect, it } from "vitest";

import { profileCopy } from "@dcl/one-ui";

import { listText } from "./collectibles";

describe("the list lines", () => {
  it("say loading, re-reading and a failed retry with the list's own noun, in English", () => {
    const text = listText(profileCopy.en);
    expect(text.loadingList("assets")).toBe("Loading assets");
    expect(text.readingAgain("assets")).toBe("Reading the assets again.");
    expect(text.retryFailed("These assets could not be read right now.")).toBe(
      "These assets could not be read right now. Trying again failed.",
    );
    expect(text.tryAgain).toBe("Try again");
  });

  it("say them in the copy they are given", () => {
    const text = listText(profileCopy.es);
    expect(text.loadingList(profileCopy.es.screens.creationsNoun)).toBe("Cargando creaciones");
    expect(text.tryAgain).toBe("Reintentar");
  });
});

describe("the tab counts", () => {
  it("count assets, creations, photos and places as the English page did", () => {
    const copy = profileCopy.en.screens;
    expect(copy.assetCount(1)).toBe("1 asset");
    expect(copy.creationCount(2, 5)).toBe("Showing 2 of 5 creations");
    expect(copy.photoCount(3, 3)).toBe("3 photos");
    expect(copy.placeCount(1, 1)).toBe("1 place");
    expect(copy.photoPosition("Photo at Genesis Plaza", 2, 7)).toBe("Photo at Genesis Plaza, 2 of 7");
  });

  it("count them in the copy they are given", () => {
    expect(profileCopy.fr.screens.placeCount(2, 9)).toBe("2 affichés sur 9 lieux");
    expect(profileCopy.zh.screens.photoCount(4, 4)).toBe("4 张照片");
  });
});
