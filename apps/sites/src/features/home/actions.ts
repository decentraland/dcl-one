import type { DownloadActionsProps, DownloadAlternative, StoreBadgeProps } from "@dcl/one-ui";
import { downloadActions, osName, STORES } from "../download/actions";
import { googlePlayHref } from "../download/google-play";
import type { DetectedPlatform } from "../download/options";
import { homeCopy } from "./locale";

// The home page's download calls, after decentraland/sites (src/components/DownloadOptions/DownloadOptions.tsx). `Download for` always shows an OS icon:
// macOS for a Mac visitor, Windows otherwise. Linux and unidentified desktops start the Windows installer; the call leads to /download when no installer host is set,
// on phones, and on 32-bit Windows. The hero groups each platform on its own; Come Hang Out puts the alternatives in one group.

const storeLinks = (googlePlay: string): Record<"ios" | "android", DownloadAlternative> => ({
  ios: {
    icon: "ios",
    label: "Download on the App Store",
    href: STORES.app_store,
    external: true,
  },
  android: {
    icon: "android",
    label: "Get it on Google Play",
    href: googlePlay,
    external: true,
  },
});

export type HomeDownloadActions = {
  hero: DownloadActionsProps;
  hangOut: DownloadActionsProps;
  store: StoreBadgeProps;
  alternateStore?: StoreBadgeProps;
};

export function homeDownloadActions(
  platform: DetectedPlatform,
  downloads: string,
  installers: boolean,
  copy = homeCopy.en.download,
  googlePlay: string = googlePlayHref(),
): HomeDownloadActions {
  const { actions, store } = downloadActions(platform, downloads, googlePlay);
  const STORE_LINKS = storeLinks(googlePlay);
  const covered = installers && platform.kind !== "mobile";
  const { os, osName: name } = actions.primary ?? {
    os: "windows",
    osName: osName("windows"),
  };
  const shared: DownloadActionsProps = {
    ...actions,
    downloads: copy.total.replace("{downloads}", downloads),
    primary: {
      label: copy.forPlatform,
      os,
      osName: name,
      href: covered && actions.primary ? actions.primary.href : "/download",
    },
    epic: actions.epic && { ...actions.epic, label: copy.onStore },
  };
  const otherOs = covered ? (actions.alternativeGroups?.[0] ?? []) : [];
  return {
    hero: {
      ...shared,
      alternativeGroups: [otherOs, [STORE_LINKS.ios], [STORE_LINKS.android]],
    },
    hangOut: {
      ...shared,
      alternativeGroups: [[...otherOs, STORE_LINKS.ios, STORE_LINKS.android]],
      fit: true,
    },
    store,
    alternateStore:
      platform.kind === "mobile"
        ? undefined
        : {
            badge: "google_play",
            label: STORE_LINKS.android.label,
            href: googlePlay,
          },
  };
}
