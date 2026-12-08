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
