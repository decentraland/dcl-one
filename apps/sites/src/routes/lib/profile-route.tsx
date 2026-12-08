import { HydrationBoundary } from "@tanstack/react-query";
import { useParams, useRouteError, useRouteLoaderData } from "react-router";

import { ProfileError } from "@dcl/one-ui";

import { normalizeAddress } from "@/data/lib/catalyst/social/profile";
import { profileKeys } from "@/data/lib/profile/queries";
import { isProfileError, profileErrorAddress, profileErrorReason, type ProfileErrorReason } from "@/features/profile/errors";
import { ProfilePage } from "@/features/profile/ProfilePage";
import { profileHref } from "@/features/profile/tabs";
import { useFailedReadRecovery } from "@/features/components/useFailedReadRecovery";

import type { ProfileLoaderData } from "./profile-loader.server";
import { absoluteImage, absoluteUrl, notFoundMeta, publicBase, socialMeta } from "./social-meta";

export async function profileClientLoader() {
  return null;
}

export function ProfileRoute({ loaderData }: { loaderData: ProfileLoaderData | null | undefined }) {
  const params = useParams();
  const root = useRouteLoaderData("root") as { sid?: string | null } | undefined;
  const sid = loaderData?.sid ?? root?.sid ?? "";
  return (
    <HydrationBoundary state={loaderData?.dehydratedState}>
      <ProfilePage
        address={params.address ?? ""}
        tabSegment={params.tab}
        ownOnServer={loaderData?.own}
        sid={sid}
      />
    </HydrationBoundary>
  );
}

export const PROFILE_DESCRIPTION = "Meet this Decentraland member: see their creations, communities, places and photos.";

export function profileMeta({
  loaderData,
  params,
  error,
  matches,
}: {
  loaderData?: ProfileLoaderData | null;
  params: { address?: string };
  error?: unknown;
  matches: Parameters<typeof publicBase>[0];
}) {
  if (isProfileError(error) && profileErrorReason(error) === "not-found") return notFoundMeta();
  const base = publicBase(matches);
  const card = loaderData?.card;
  const address = loaderData?.address ?? normalizeAddress(params.address);
  return socialMeta({
    title: card?.name ? `${card.name} - Decentraland Profile` : "Decentraland Profile",
    description: card?.description ?? PROFILE_DESCRIPTION,
    image: absoluteImage(base, card?.image),
    smallImage: true,
    type: "profile",
    url: address ? absoluteUrl(base, profileHref(address)) : undefined,
  });
}

const COPY: Record<ProfileErrorReason, (address: string) => { title: string; body: string }> = {
  "not-found": (address) => ({
    title: "Profile not found",
    body: `The address "${address}" is not a valid Ethereum address.`,
  }),
  unavailable: () => ({
    title: "Profile unavailable",
    body: "We couldn't load this profile right now. Try again in a moment.",
  }),
};

export function ProfileErrorBoundary() {
  const error = useRouteError();
  const params = useParams();
  const address = normalizeAddress(params.address);
  if (!isProfileError(error)) throw error;
  const reason = profileErrorReason(error);
  const copy = COPY[reason](profileErrorAddress(error) ?? params.address ?? "");

  const retry = useFailedReadRecovery(profileKeys.profile(address));

  return <ProfileError {...copy} onRetry={reason === "unavailable" ? retry : undefined} />;
}
