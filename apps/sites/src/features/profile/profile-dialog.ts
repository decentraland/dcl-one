import { createContext, type ReactNode } from "react";

import type { ProfileVM } from "@/data/lib/catalyst/social/profile";
import type { ProfileTab } from "./tabs";

export const RenderMemberProfile = createContext<((profile: ProfileVM, hasProfile: boolean, tab: ProfileTab) => ReactNode) | null>(null);

export const ProfileDialogNavigation = createContext<{
  selectTab: (id: ProfileTab) => void;
  /** A phone shows the member's menu or one section; the dialog keeps which, as the page's URL does. */
  mobileView: "menu" | "section";
  showMenu: () => void;
  showMutual: (address: string, count: number) => void;
} | null>(null);
