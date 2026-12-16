import { useLocation } from "react-router";
import { CreatorFund } from "@dcl/one-ui";

import SitesLayout from "@/features/components/chrome/SitesLayout";
import {
  CREATOR_FUND_FAQ,
  CREATOR_FUND_CONTACT_EMAIL,
  CREATOR_FUND_CONTACT_PROMPT,
} from "@/features/creator-fund/faq";
import { googlePlayHref } from "@/features/download/google-play";

import { publicBase } from "../lib/social-meta";
import { staticPageMeta } from "../lib/static-page-meta";
import type { Route } from "./+types/creator-fund";

export function meta({ matches }: Route.MetaArgs) {
  return staticPageMeta("/creator-fund", publicBase(matches), {
    image:
      "https://cdn.decentraland.org/@dcl/sites/0.79.1-42864292937.commit-3d85c0e/images/creator-fund-share.jpg",
  });
}

export default function CreatorFundPage() {
  const { search } = useLocation();
  return (
    <SitesLayout hideNav>
      <CreatorFund
        faq={CREATOR_FUND_FAQ}
        contactEmail={CREATOR_FUND_CONTACT_EMAIL}
        contactPrompt={CREATOR_FUND_CONTACT_PROMPT}
        googlePlayHref={googlePlayHref(search)}
      />
    </SitesLayout>
  );
}
