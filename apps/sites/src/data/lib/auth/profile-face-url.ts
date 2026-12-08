import { siteBase } from "../catalyst/bases";

const PROFILE_IMAGE_HOST = /^(?:profile-images\.decentraland\.org|profile-images-bucket-[a-z0-9]+\.s3\.[a-z0-9-]+\.amazonaws\.com)$/;

/**
 * A profile snapshot through the local image cache, not the upstream redirect. The URL is for a
 * browser, so it uses this site's public base.
 */
export function profileSnapshotUrl(
  value: string | undefined,
  file: "face.png" | "body.png",
  base = siteBase(),
): string {
  if (!value) return "";
  if (/^https?:\/\//i.test(value)) {
    try {
      const url = new URL(value);
      const path = url.pathname.match(/^\/(?:v1\/)?entities\/([a-zA-Z0-9]+)\/(face|body)\.png$/);
      if (PROFILE_IMAGE_HOST.test(url.hostname)) {
        return path && `${path[2]}.png` === file
          ? `${base}/profile-images/entities/${path[1]}/${file}`
          : "";
      }
    } catch {
      return "";
    }
    return value;
  }
  if (value.startsWith("data:") || value.startsWith("/")) return value;
  return `${base}/content/contents/${value}`;
}

export function profileFaceUrl(face: string | undefined, base = siteBase()): string {
  return profileSnapshotUrl(face, "face.png", base);
}
