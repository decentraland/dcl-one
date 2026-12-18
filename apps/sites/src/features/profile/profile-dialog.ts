import { createContext, type ReactNode } from "react";

import type { ProfileVM } from "@/data/lib/catalyst/social/profile";
import type { ProfileTab } from "./tabs";

export const RenderMemberProfile = createContext<((profile: ProfileVM, hasProfile: boolean, tab: ProfileTab) => ReactNode) | null>(null);

export const ProfileDialogNavigation = createContext<{
  selectTab: (id: ProfileTab) => void;
  showMutual: (address: string, count: number) => void;
} | null>(null);
