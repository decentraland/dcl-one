import { createContext } from "react";

import type { ProfileTab } from "./tabs";

export const ProfileDialogNavigation = createContext<{
  selectTab: (id: ProfileTab) => void;
  showMutual: (address: string, count: number) => void;
} | null>(null);
