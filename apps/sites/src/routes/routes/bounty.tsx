// Keep page and control styles in the document route's initial CSS dependencies.
import "@dcl/one-ui/apps/sites/legal/BountyPage.module.css";
import "@dcl/one-ui/components/Button/Button.module.css";
import "@dcl/one-ui/components/Tag/Tag.module.css";
import "@dcl/one-ui/components/Tabs/Tabs.module.css";
import { BountyPage } from "@dcl/one-ui";
import SitesLayout from "@/features/components/chrome/SitesLayout";
import { socialMeta } from "../lib/social-meta";

export function meta() {
  return socialMeta({
    title: "Bug Bounty | Decentraland",
    description: "Decentraland bug bounty reference: rewards, assets in scope, eligibility and responsible reporting guidance.",
  });
}

export default function BountyRoute() {
  return <SitesLayout active="none"><BountyPage /></SitesLayout>;
}
