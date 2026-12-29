import { describe, expect, it } from "vitest";

import { profileCopy } from "@dcl/one-ui";

import { formatPhotoDate, type ProfilePhoto } from "@/data/lib/catalyst/social/photos";

import { photoDestination, photoDetails, photoLabel } from "./photo-view";

// 23:30 UTC on 8 Nov 2026: a positive offset can move it to the next day.
const PHOTO: ProfilePhoto = {
  thumbnailUrl: "https://photos.example/thumb.png",
  isPublic: true,
  id: "11111111-1111-4111-8111-111111111111",
  url: "https://photos.example/photo.png",
  dateTime: String(Date.UTC(2026, 10, 8, 23, 30) / 1000),
  realm: "",
  scene: { name: "Genesis Plaza", x: "0", y: "0" },
  author: { name: "Alice", address: "" },
  people: [],
};

describe("formatPhotoDate", () => {
  it("writes the date in English by default, on the UTC day", () => {
    expect(formatPhotoDate(PHOTO.dateTime)).toBe("November 08, 2026");
  });

  it("writes the date in the locale it is given", () => {
    expect(formatPhotoDate(PHOTO.dateTime, "es-ES")).toBe("08 de noviembre de 2026");
  });

  it("stays empty for a date it cannot read, in any locale", () => {
    expect(formatPhotoDate("not a date", "ja-JP")).toBe("");
  });
});

describe("photoDestination", () => {
  it.each(["name.dcl.eth", "name.eth", " Sub.Name.ETH "])("names the world of a photo taken in %s", (realm) => {
    expect(photoDestination({ ...PHOTO, realm }).realm).toBe(realm.trim().toLowerCase());
  });

  it.each(["main", "https://name.eth", "http://realm.example/name.eth", "a_b.eth", "a..eth", ""])("names no world for %s", (realm) => {
    expect(photoDestination({ ...PHOTO, realm }).realm).toBeUndefined();
  });
});

describe("Reels sharing", () => {
  it("keeps the English X post and clipboard feedback", () => {
    expect(profileCopy.en.photos).toMatchObject({
      shareText: "Happening right now in @decentraland.\n\nCome hang out 👋",
      linkCopied: "Link copied!",
    });
  });
});

describe("photoLabel", () => {
  it("names the photo in English, as the Reels pages show it", () => {
    expect(photoLabel(PHOTO, profileCopy.en.photos)).toBe("Photo at Genesis Plaza, November 08, 2026");
  });

  it("names the photo in the copy it is given", () => {
    expect(photoLabel(PHOTO, profileCopy.es.photos)).toBe("Foto en Genesis Plaza, 08 de noviembre de 2026");
  });

  it("leaves the date out when it cannot be read", () => {
    expect(photoLabel({ ...PHOTO, dateTime: "" }, profileCopy.fr.photos)).toBe("Photo à Genesis Plaza");
  });
});

describe("photoDetails", () => {
  it("dates the details in the given locale", () => {
    expect(photoDetails(PHOTO, {}, profileCopy.en.photos).date).toBe("November 08, 2026");
    expect(photoDetails(PHOTO, {}, profileCopy.es.photos).date).toBe(
      "08 de noviembre de 2026",
    );
  });
});
