import type { SitesLocaleHandle } from "@dcl/one-ui";
import type { AgentMarkdownHandle } from "@/data/lib/agent/markdown";

import { profileLoader } from "../lib/profile-loader.server";
import { ProfileErrorBoundary, ProfileRoute, profileClientLoader, profileMeta } from "../lib/profile-route";

import type { Route } from "./+types/profile_.$address.($tab)";

export const loader = ({ request, context, params }: Route.LoaderArgs) => profileLoader(request, context, params);
export const clientLoader = profileClientLoader;
export const meta = profileMeta;
export const ErrorBoundary = ProfileErrorBoundary;
export const handle = {
  agentMarkdown: "profileDetail",
  sitesLocalized: true,
} satisfies AgentMarkdownHandle & SitesLocaleHandle;

export default function ProfileAddress({ loaderData }: Route.ComponentProps) {
  return <ProfileRoute loaderData={loaderData} />;
}
